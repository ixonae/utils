const JpegMetadata = (() => {
  const exifHeader = [0x45, 0x78, 0x69, 0x66, 0, 0];
  const altExifHeader = [0x45, 0x78, 0x69, 0x66, 0, 0xff];
  const encoder = new TextEncoder();
  const xmpHeaders = [
    encoder.encode("http://ns.adobe.com/xap/1.0/\0"),
    encoder.encode("http://ns.adobe.com/xmp/extension/\0"),
    encoder.encode("XMP\0"), // Nonstandard header used by some writers.
  ];
  const mediaIndexHeaders = [
    encoder.encode("MPF\0"),
    encoder.encode("urn:iso:std:iso:ts:21496:-1\0"),
  ];
  const jpegXtIdentifier = encoder.encode("JP");
  const jumbfBoxType = encoder.encode("jumb");
  const photoshopHeader = encoder.encode("Photoshop 3.0\0");
  const legacyPhotoshopHeader = encoder.encode("Adobe_Photoshop2.5:");
  // 8BIM, plus the MeSa (ImageReady), PHUT, AgHg and DCSR variants.
  const photoshopResourceSignatures = new Set([
    0x3842494d, 0x4d655361, 0x50485554, 0x41674867, 0x44435352,
  ]);
  // IPTC, thumbnails that can carry their own metadata, embedded EXIF/XMP
  // copies, and the IPTC digest.
  const photoshopLocationResources = new Set([
    0x0404, 0x0409, 0x040c, 0x0422, 0x0423, 0x0424, 0x0425,
  ]);
  const utf8Type = 129;
  const typeSizes = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];
  typeSizes[utf8Type] = 1;
  const subDirectoryNames = {
    0x8769: "ExifIFD",
    0x8825: "GPSIFD",
    0xa005: "InteropIFD",
  };
  const maxTiffSize = 0xffff - 2 - exifHeader.length;

  // Visit markers between scans as well as those before the first scan.
  function* segments(bytes) {
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error("Not a JPEG.");

    let offset = 2;
    let inScan = false;
    while (offset < bytes.length) {
      if (inScan) offset = bytes.indexOf(0xff, offset);
      if (offset === -1) break;
      const start = offset;
      offset = findMarkerCode(bytes, start);
      const marker = bytes[offset++];
      const restart = marker >= 0xd0 && marker <= 0xd7;
      if (inScan && (marker === 0 || restart)) continue;
      if (marker === 0xd9) {
        yield { marker, start, end: offset };
        return;
      }
      if (marker === 0x01) continue; // TEM is a standalone marker.
      const segment = readSegment(bytes, marker, start, offset, restart);
      offset = segment.end;
      yield segment;
      inScan = marker === 0xda || (inScan && marker === 0xdc); // SOS or in-scan DNL.
    }
    throw new Error("JPEG is missing its end marker.");
  }

  function findMarkerCode(bytes, offset) {
    if (bytes[offset++] !== 0xff) throw new Error("Invalid JPEG marker.");
    while (bytes[offset] === 0xff) offset++;
    return offset;
  }

  function readSegment(bytes, marker, start, offset, restart) {
    if (
      marker < 0xc0 ||
      marker === 0xd8 ||
      restart ||
      offset + 2 > bytes.length
    ) {
      throw new Error("Invalid JPEG marker.");
    }
    const length = (bytes[offset] << 8) | bytes[offset + 1];
    const end = offset + length;
    if (length < 2 || end > bytes.length)
      throw new Error("Invalid JPEG segment length.");
    return { marker, start, payload: offset + 2, end };
  }

  function hasPrefix(bytes, segment, prefix) {
    return (
      segment.payload + prefix.length <= segment.end &&
      prefix.every((byte, index) => bytes[segment.payload + index] === byte)
    );
  }

  function isExif(bytes, segment) {
    // Some cameras write "Exif\0\xff" instead of "Exif\0\0".
    return (
      segment.marker === 0xe1 &&
      (hasPrefix(bytes, segment, exifHeader) ||
        hasPrefix(bytes, segment, altExifHeader))
    );
  }

  function isXmp(bytes, segment) {
    return (
      segment.marker === 0xe1 &&
      xmpHeaders.some((header) => hasPrefix(bytes, segment, header))
    );
  }

  function isMediaIndex(bytes, segment) {
    return (
      segment.marker === 0xe2 &&
      mediaIndexHeaders.some((header) => hasPrefix(bytes, segment, header))
    );
  }

  function isJumbf(bytes, segment) {
    if (
      segment.marker !== 0xeb ||
      !hasPrefix(bytes, segment, jpegXtIdentifier)
    ) {
      return false;
    }
    // Each fragment repeats the JPEG XT fields and the box type.
    const boxType = { payload: segment.payload + 12, end: segment.end };
    return hasPrefix(bytes, boxType, jumbfBoxType);
  }

  class AppendedMediaError extends Error {
    constructor() {
      super("This JPEG contains data after the main image.");
    }
  }

  class JumbfMetadataError extends Error {
    constructor() {
      super(
        "This JPEG contains boxed metadata, such as Content Credentials, that may include location data. Use Strip All to remove it.",
      );
    }
  }

  function rewrite(bytes, replace, { trailer = "preserve" } = {}) {
    const parts = [];
    let copied = 0;
    let end = bytes.length;
    for (const segment of segments(bytes)) {
      if (
        segment.marker === 0xd9 &&
        segment.end < bytes.length &&
        trailer === "reject"
      ) {
        throw new AppendedMediaError();
      }
      if (segment.marker === 0xd9 && trailer === "discard") end = segment.end;
      const replacement = replace(segment);
      if (replacement === undefined) continue;
      parts.push(bytes.subarray(copied, segment.start));
      if (replacement !== null) parts.push(replacement);
      copied = segment.end;
    }
    if (copied === 0 && end === bytes.length) return bytes;
    parts.push(bytes.subarray(copied, end));
    return joinBytes(parts);
  }

  function joinBytes(parts) {
    const result = new Uint8Array(
      parts.reduce((size, part) => size + part.length, 0),
    );
    let offset = 0;
    for (const part of parts) {
      result.set(part, offset);
      offset += part.length;
    }
    return result;
  }

  function* photoshopResourceRanges(resources) {
    const view = new DataView(
      resources.buffer,
      resources.byteOffset,
      resources.byteLength,
    );
    let offset = 0;

    while (offset < resources.length) {
      if (
        resources.length - offset < 12 ||
        !photoshopResourceSignatures.has(view.getUint32(offset))
      ) {
        throw new Error("Invalid Photoshop image resource.");
      }
      const id = view.getUint16(offset + 4);
      const nameSize = 1 + resources[offset + 6];
      const sizeOffset = offset + 6 + nameSize + (nameSize % 2);
      if (sizeOffset + 4 > resources.length)
        throw new Error("Invalid Photoshop resource name.");
      const size = view.getUint32(sizeOffset);
      const end = sizeOffset + 4 + size + (size % 2);
      if (end > resources.length)
        throw new Error("Invalid Photoshop resource length.");
      yield { id, start: offset, end };
      offset = end;
    }
  }

  function compactPhotoshopChunks(resources, chunks) {
    const kept = new Uint32Array(chunks.length);
    let chunkIndex = 0;
    let chunkStart = 0;

    for (const { id, start, end } of photoshopResourceRanges(resources)) {
      // Retain each slice in its original marker. Readers that parse markers
      // separately can still read every resource that was originally whole.
      const keep = !photoshopLocationResources.has(id);
      let offset = start;
      while (offset < end) {
        const chunkEnd = chunkStart + chunks[chunkIndex].length;
        if (offset === chunkEnd) {
          chunkIndex++;
          chunkStart = chunkEnd;
          continue;
        }
        const sliceEnd = Math.min(chunkEnd, end);
        if (keep) {
          const destination = chunkStart + kept[chunkIndex];
          if (destination !== offset)
            resources.copyWithin(destination, offset, sliceEnd);
          kept[chunkIndex] += sliceEnd - offset;
        }
        offset = sliceEnd;
      }
    }
    return kept;
  }

  function photoshopLocationEdits(bytes) {
    const photoshopSegments = [];
    for (const segment of segments(bytes)) {
      if (segment.marker !== 0xed) continue;
      if (hasPrefix(bytes, segment, legacyPhotoshopHeader)) {
        throw new Error("Unsupported legacy Photoshop metadata.");
      }
      if (hasPrefix(bytes, segment, photoshopHeader))
        photoshopSegments.push(segment);
    }
    const edits = new Map();
    if (photoshopSegments.length === 0) return edits;

    // Photoshop can split a resource across several APP13 segments.
    const chunks = photoshopSegments.map(({ payload, end }) =>
      bytes.subarray(payload + photoshopHeader.length, end),
    );
    const resources = joinBytes(chunks);
    const kept = compactPhotoshopChunks(resources, chunks);
    let offset = 0;
    photoshopSegments.forEach((segment, index) => {
      const chunk = resources.subarray(offset, offset + kept[index]);
      offset += chunks[index].length;
      if (chunk.length === chunks[index].length) return;
      if (chunk.length === 0) {
        edits.set(segment.start, null);
      } else {
        const length = 2 + photoshopHeader.length + chunk.length;
        edits.set(
          segment.start,
          joinBytes([
            Uint8Array.of(0xff, 0xed, length >> 8, length & 0xff),
            photoshopHeader,
            chunk,
          ]),
        );
      }
    });
    return edits;
  }

  function encodeExif(tiff) {
    if (tiff.length > maxTiffSize)
      throw new Error("EXIF data exceeds the JPEG segment limit.");
    const length = 2 + exifHeader.length + tiff.length;
    const segment = new Uint8Array(2 + length);
    segment.set([0xff, 0xe1, length >> 8, length & 0xff]);
    segment.set(exifHeader, 4);
    segment.set(tiff, 4 + exifHeader.length);
    return segment;
  }

  // A TIFF directory may be reached once per EXIF segment. Bound the walk as
  // well as the bytes it may read, including values shared by several tags.
  function createTiffBudget(size) {
    const visited = new Set();
    let remaining = size * 4;
    return {
      visit(offset, depth) {
        if (visited.has(offset) || depth > 16) {
          throw new Error("Invalid EXIF directory structure.");
        }
        visited.add(offset);
      },
      read(offset, length) {
        if (
          offset < 0 ||
          length < 0 ||
          length > size - offset ||
          length > remaining
        ) {
          throw new Error("Invalid EXIF data range.");
        }
        remaining -= length;
      },
    };
  }

  function readTiff(bytes, { skipUnsupportedTypes = false } = {}) {
    if (bytes.length < 8 || bytes.length > maxTiffSize)
      throw new Error("Invalid EXIF TIFF header.");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const order = view.getUint16(0);
    const littleEndian = order === 0x4949;
    const u16 = (offset) => view.getUint16(offset, littleEndian);
    const u32 = (offset) => view.getUint32(offset, littleEndian);
    if ((!littleEndian && order !== 0x4d4d) || u16(2) !== 42) {
      throw new Error("Invalid EXIF TIFF header.");
    }
    const budget = createTiffBudget(bytes.length);
    const ranges = [[0, 8]];
    let unsupportedTypes = false;

    function readEntry(entryOffset, ifdName, depth, pointerTags) {
      const tagId = u16(entryOffset);
      const type = u16(entryOffset + 2);
      const count = u32(entryOffset + 4);
      const subIFDName = subDirectoryNames[tagId];
      if (!typeSizes[type]) {
        if (!skipUnsupportedTypes || subIFDName)
          throw new Error("Unknown EXIF value type.");
        unsupportedTypes = true;
        return undefined;
      }
      const totalBytes = count * typeSizes[type];
      const valueOffset =
        totalBytes > 4 ? u32(entryOffset + 8) : entryOffset + 8;
      budget.read(valueOffset, totalBytes);
      if (totalBytes > 4) ranges.push([valueOffset, valueOffset + totalBytes]);

      let subIFD;
      if (subIFDName) {
        if (type !== 4 || count !== 1 || pointerTags.has(tagId)) {
          throw new Error("Invalid EXIF directory pointer.");
        }
        pointerTags.add(tagId);
        subIFD = readDirectory(u32(valueOffset), subIFDName, depth + 1);
      }
      const key = `${ifdName}:0x${tagId.toString(16).padStart(4, "0")}`;
      return {
        tagId,
        type,
        count,
        totalBytes,
        valueOffset,
        entryOffset,
        ifdName,
        key,
        subIFD,
      };
    }

    function readDirectory(offset, ifdName, depth) {
      budget.visit(offset, depth);
      if (offset < 8 || offset + 2 > bytes.length)
        throw new Error("Invalid EXIF directory offset.");
      const count = u16(offset);
      const directoryLength = 2 + count * 12 + 4;
      budget.read(offset, directoryLength);
      ranges.push([offset, offset + directoryLength]);
      const entries = [];
      const pointerTags = new Set();
      for (let i = 0; i < count; i++) {
        const entry = readEntry(
          offset + 2 + i * 12,
          ifdName,
          depth,
          pointerTags,
        );
        if (entry) entries.push(entry);
      }
      const next = u32(offset + 2 + count * 12);
      if (next && ifdName !== "IFD0")
        throw new Error("Unsupported linked EXIF directory.");
      return { entries, ifdName, next };
    }

    const ifd0 = readDirectory(u32(4), "IFD0", 0);
    const ifd1 = ifd0.next ? readDirectory(ifd0.next, "IFD1", 0) : null;
    return { ifd0, ifd1, littleEndian, ranges, unsupportedTypes };
  }

  function validateTiffRanges(ranges) {
    ranges.sort(([a], [b]) => a - b);
    for (let i = 1; i < ranges.length; i++) {
      if (ranges[i][0] < ranges[i - 1][1])
        throw new Error("Overlapping EXIF data.");
    }
  }

  function exifTiff(bytes, segment) {
    return bytes.subarray(segment.payload + exifHeader.length, segment.end);
  }

  return {
    segments,
    isExif,
    isXmp,
    isMediaIndex,
    isJumbf,
    photoshopLocationEdits,
    AppendedMediaError,
    JumbfMetadataError,
    rewrite,
    encodeExif,
    exifTiff,
    maxTiffSize,
    typeSizes,
    utf8Type,
    readTiff,
    validateTiffRanges,
    createTiffBudget,
  };
})();

if (typeof module !== "undefined" && module.exports)
  module.exports = JpegMetadata;
