const exifWriterJpeg =
  typeof module !== "undefined" && module.exports
    ? require("../../shared/utils/jpeg-metadata.js")
    : JpegMetadata;

/** Remove every EXIF segment while preserving other JPEG metadata. */
function stripAllExif(jpegBytes) {
  return exifWriterJpeg.rewrite(jpegBytes, (segment) =>
    exifWriterJpeg.isExif(jpegBytes, segment) ? null : undefined,
  );
}

const jfifIdentifier = [0x4a, 0x46, 0x49, 0x46, 0x00];
const adobeIdentifier = [0x41, 0x64, 0x6f, 0x62, 0x65];
// JFIF 1.01, unitless density, no embedded thumbnail.
const jfifColorMarker = Uint8Array.of(
  0xff,
  0xe0,
  0,
  16,
  ...jfifIdentifier,
  1,
  1,
  0,
  0,
  1,
  0,
  1,
  0,
  0,
);

function stripJfifMetadata(bytes, payload) {
  const density = new DataView(bytes.buffer, bytes.byteOffset + payload + 8, 4);
  const horizontal = density.getUint16(0);
  const vertical = density.getUint16(2);
  if (horizontal === 0 || vertical === 0 || horizontal === vertical) {
    return jfifColorMarker;
  }

  let divisor = horizontal;
  let remainder = vertical;
  while (remainder !== 0) {
    [divisor, remainder] = [remainder, divisor % remainder];
  }
  const marker = jfifColorMarker.slice();
  const aspect = new DataView(marker.buffer, 12, 4);
  aspect.setUint16(0, horizontal / divisor);
  aspect.setUint16(2, vertical / divisor);
  return marker;
}

/** Remove JPEG application metadata, comments, and data after the image. */
function stripJpegMetadata(jpegBytes) {
  return exifWriterJpeg.rewrite(
    jpegBytes,
    ({ marker, payload, end }) => {
      // Rebuild color interpretation markers without resolution, flags or thumbnails.
      if (
        marker === 0xe0 &&
        end - payload >= 14 &&
        jfifIdentifier.every(
          (byte, index) => jpegBytes[payload + index] === byte,
        )
      ) {
        return stripJfifMetadata(jpegBytes, payload);
      }
      if (
        marker === 0xee &&
        end - payload >= 12 &&
        adobeIdentifier.every(
          (byte, index) => jpegBytes[payload + index] === byte,
        )
      ) {
        const transform = jpegBytes[payload + 11];
        if (transform <= 2)
          return Uint8Array.of(
            0xff,
            0xee,
            0,
            14,
            ...adobeIdentifier,
            0,
            100,
            0,
            0,
            0,
            0,
            transform,
          );
      }
      if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) return null;
    },
    { trailer: "discard" },
  );
}

/** Remove selected EXIF tag keys from every EXIF segment. */
function stripSelectedTags(jpegBytes, tagKeysToRemove, options) {
  return editExif(
    jpegBytes,
    (entry) =>
      tagKeysToRemove.has(entry.key) ||
      (options?.stillOnly && entry.tagId === tiffXmpTag),
    options,
  );
}

const tiffXmpTag = 0x02bc;
// TIFF containers for XMP, IPTC, and Photoshop image resources, respectively.
const locationMetadataTags = new Set([tiffXmpTag, 0x83bb, 0x8649]);

/** Remove GPS directories, XMP (including extended XMP), and IPTC. */
function stripGpsMetadata(jpegBytes, options) {
  return editExif(
    jpegBytes,
    (entry) =>
      entry.subIFD?.ifdName === "GPSIFD" ||
      locationMetadataTags.has(entry.tagId),
    { ...options, removeLocationMetadata: true },
  );
}

function editExif(
  jpegBytes,
  removeEntry,
  { stillOnly = false, removeLocationMetadata = false } = {},
) {
  const photoshopEdits = removeLocationMetadata
    ? exifWriterJpeg.photoshopLocationEdits(jpegBytes)
    : null;
  return exifWriterJpeg.rewrite(
    jpegBytes,
    (segment) => {
      if (removeLocationMetadata && exifWriterJpeg.isJumbf(jpegBytes, segment))
        throw new exifWriterJpeg.JumbfMetadataError();
      if (photoshopEdits?.has(segment.start))
        return photoshopEdits.get(segment.start);
      if (removeLocationMetadata) {
        const jfxx = cleanJfxxThumbnail(jpegBytes, segment);
        if (jfxx) return jfxx;
      }
      if (
        (stillOnly || removeLocationMetadata) &&
        exifWriterJpeg.isXmp(jpegBytes, segment)
      ) {
        return null;
      }
      if (stillOnly && exifWriterJpeg.isMediaIndex(jpegBytes, segment))
        return null;
      if (exifWriterJpeg.isExif(jpegBytes, segment)) {
        return editExifSegment(
          exifWriterJpeg.exifTiff(jpegBytes, segment),
          removeEntry,
          removeLocationMetadata,
        );
      }
    },
    { trailer: stillOnly ? "discard" : "reject" },
  );
}

const jfxxIdentifier = [0x4a, 0x46, 0x58, 0x58, 0x00];
const jfxxJpegThumbnail = 0x10;

/**
 * Remove application metadata from a JPEG-coded JFXX thumbnail, which can
 * carry its own EXIF. Returns the rebuilt APP0 segment, or undefined when the
 * segment is not such a thumbnail or holds no metadata.
 */
function cleanJfxxThumbnail(bytes, { marker, payload, end }) {
  const header = jfxxIdentifier.length + 1;
  if (
    marker !== 0xe0 ||
    end - payload <= header ||
    !jfxxIdentifier.every((byte, index) => bytes[payload + index] === byte) ||
    bytes[payload + jfxxIdentifier.length] !== jfxxJpegThumbnail
  ) {
    return undefined;
  }
  const original = bytes.subarray(payload + header, end);
  const cleaned = stripJpegMetadata(original);
  if (cleaned === original) return undefined;
  const length = 2 + header + cleaned.length;
  return Uint8Array.from([
    0xff,
    0xe0,
    length >> 8,
    length & 0xff,
    ...bytes.subarray(payload, payload + header),
    ...cleaned,
  ]);
}

function editExifSegment(tiff, removeEntry, removeLocationMetadata) {
  const { ifd0, ifd1, littleEndian, ranges } = exifWriterJpeg.readTiff(tiff);
  let changed = false;

  function filterDirectory(directory) {
    const entries = [];
    for (const entry of directory.entries) {
      if (removeEntry(entry)) {
        changed = true;
      } else if (entry.subIFD) {
        const subIFD = filterDirectory(entry.subIFD);
        if (subIFD.entries.length > 0) entries.push({ ...entry, subIFD });
      } else {
        const { valueOffset, totalBytes } = entry;
        const valueBytes = tiff.subarray(valueOffset, valueOffset + totalBytes);
        entries.push({ ...entry, valueBytes });
      }
    }
    return { entries, ifdName: directory.ifdName };
  }

  const primary = filterDirectory(ifd0);
  const thumbnail = ifd1 ? filterDirectory(ifd1) : null;
  // Location cleanup must also inspect an embedded thumbnail for metadata.
  const thumbnailData =
    thumbnail && (changed || removeLocationMetadata)
      ? prepareThumbnail(tiff, thumbnail, littleEndian, ranges)
      : null;
  // Leave segments that need no rewrite untouched, even with shared values.
  if (!changed && !thumbnailData?.cleanedThumbnail) return undefined;
  if (countAllEntries(primary) + countAllEntries(thumbnail) === 0) return null;
  // Shared or overlapping ranges can carry removed values into retained tags.
  exifWriterJpeg.validateTiffRanges(ranges);

  return exifWriterJpeg.encodeExif(
    rebuildTiff(!littleEndian, primary, thumbnail, thumbnailData?.imageData),
  );
}

/** Collect the image bytes referenced by the retained thumbnail fields. */
function prepareThumbnail(tiff, directory, littleEndian, ranges) {
  const imageData = [];
  const jpegOffset = 0x0201; // JPEGInterchangeFormat
  const stripOffsets = 0x0111;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  function readNumber(entry, index) {
    return entry.type === 3
      ? view.getUint16(entry.valueOffset + index * 2, littleEndian)
      : view.getUint32(entry.valueOffset + index * 4, littleEndian);
  }

  for (const [offsetTag, lengthTag] of [
    [jpegOffset, 0x0202],
    [stripOffsets, 0x0117],
  ]) {
    const offsets = directory.entries.filter(
      (entry) => entry.tagId === offsetTag,
    );
    const lengths = directory.entries.filter(
      (entry) => entry.tagId === lengthTag,
    );
    if (offsets.length === 0 || lengths.length === 0) {
      // A selected field may leave its companion without any image data.
      if (offsets.length > 0 || lengths.length > 0) {
        directory.entries = directory.entries.filter(
          (entry) => entry.tagId !== offsetTag && entry.tagId !== lengthTag,
        );
      }
      continue;
    }
    const [offsetEntry] = offsets;
    const [lengthEntry] = lengths;
    const jpeg = offsetTag === jpegOffset;
    if (
      offsets.length !== 1 ||
      lengths.length !== 1 ||
      offsetEntry.count === 0 ||
      offsetEntry.count !== lengthEntry.count ||
      (jpeg &&
        (offsetEntry.count !== 1 ||
          offsetEntry.type !== 4 ||
          lengthEntry.type !== 4)) ||
      [offsetEntry, lengthEntry].some(({ type }) => type !== 3 && type !== 4)
    ) {
      throw new Error("Invalid EXIF thumbnail fields.");
    }
    const blocks = [];
    for (let index = 0; index < offsetEntry.count; index++) {
      const start = readNumber(offsetEntry, index);
      const size = readNumber(lengthEntry, index);
      const end = start + size;
      if (size === 0 || end > tiff.length)
        throw new Error("Invalid EXIF thumbnail range.");
      ranges.push([start, end]);
      blocks.push(tiff.subarray(start, end));
    }
    offsetEntry.valueBytes = new Uint8Array(offsetEntry.totalBytes);
    imageData.push({ offsetEntry, lengthEntry, blocks, jpeg });
  }

  const jpegThumbnail = imageData.find((image) => image.jpeg);
  const cleanedThumbnail = jpegThumbnail
    ? cleanJpegThumbnail(jpegThumbnail, littleEndian)
    : false;
  return { imageData, cleanedThumbnail };
}

function cleanJpegThumbnail(image, littleEndian) {
  // Embedded JPEGs may contain their own application metadata in some files.
  const original = image.blocks[0];
  const cleaned = stripJpegMetadata(original);
  if (
    cleaned === original ||
    (cleaned.length === original.length &&
      cleaned.every((byte, index) => byte === original[index]))
  ) {
    return false;
  }
  image.blocks[0] = cleaned;
  image.lengthEntry.valueBytes = new Uint8Array(4);
  new DataView(image.lengthEntry.valueBytes.buffer).setUint32(
    0,
    cleaned.length,
    littleEndian,
  );
  return true;
}

/**
 * Recursively counts leaf (non-sub-IFD) entries across an IFD and all of its
 * nested sub-IFDs.
 *
 * @param {{entries: Array}} ifd - The IFD object whose entries to count.
 * @returns {number} Total number of leaf entries. Returns 0 if the IFD is
 *   null or has no entries.
 */
function countAllEntries(ifd) {
  if (!ifd?.entries) return 0;
  let count = 0;
  for (const entry of ifd.entries) {
    if (entry.subIFD) {
      count += countAllEntries(entry.subIFD);
    } else {
      count++;
    }
  }
  return count;
}

/**
 * Flattens the IFD tree into an ordered list suitable for sequential writing.
 * Plain entries and sub-IFD entries are separated: sub-IFD pointers are
 * replaced with placeholder entries whose offsets will be fixed up later.
 * The resulting list records fixup information so that sub-IFD pointer values
 * can be patched to the correct offsets after layout.
 *
 * @param {{entries: Array, ifdName: string}} ifd0 - The primary IFD (IFD0).
 * @param {{entries: Array, ifdName: string}|null} ifd1 - The thumbnail IFD
 *   (IFD1), or null if there is no thumbnail.
 * @returns {{ifdsToWrite: Array, subIFDFixups: Array<{parentIfdIdx: number, tagId: number, subIfdIdx: number}>, ifd1Idx: number}}
 *   ifdsToWrite is the flat list of IFDs in write order; subIFDFixups records
 *   which parent entries need their value patched to a sub-IFD offset;
 *   ifd1Idx is the index of IFD1 in ifdsToWrite (-1 if absent).
 */
function collectIFDs(ifd0, ifd1) {
  const ifdsToWrite = [];
  const subIFDFixups = [];

  function collectIFD(ifd) {
    const idx = ifdsToWrite.length;
    const plainEntries = [];
    const subEntries = [];

    for (const entry of ifd.entries) {
      if (entry.subIFD) {
        subEntries.push(entry);
      } else {
        plainEntries.push(entry);
      }
    }

    const allEntries = [
      ...plainEntries,
      ...subEntries.map((e) => ({
        tagId: e.tagId,
        type: 4,
        count: 1,
        totalBytes: 4,
        valueBytes: new Uint8Array(4),
        isSubIFDPointer: true,
      })),
    ];

    allEntries.sort((a, b) => a.tagId - b.tagId);
    ifdsToWrite.push({ entries: allEntries, ifdName: ifd.ifdName });

    for (const entry of subEntries) {
      const subIdx = ifdsToWrite.length;
      subIFDFixups.push({
        parentIfdIdx: idx,
        tagId: entry.tagId,
        subIfdIdx: subIdx,
      });
      collectIFD(entry.subIFD);
    }
  }

  collectIFD(ifd0);
  let ifd1Idx = -1;
  if (ifd1 && ifd1.entries.length > 0) {
    ifd1Idx = ifdsToWrite.length;
    collectIFD(ifd1);
  }

  return { ifdsToWrite, subIFDFixups, ifd1Idx };
}

/**
 * Two-pass offset calculation for the TIFF structure. The first pass assigns
 * byte offsets for each IFD (entry count + 12-byte entries + next-IFD
 * pointer). The second pass assigns offsets for overflow data blocks (entry
 * values that exceed 4 bytes), with 2-byte alignment padding.
 *
 * @param {Array<{entries: Array}>} ifdsToWrite - Flat list of IFDs to lay out.
 * @returns {{ifdOffsets: number[], dataBlocks: Array<{ifdIdx: number, entryIdx: number, offset: number}>, totalSize: number}}
 *   ifdOffsets maps each IFD index to its byte offset; dataBlocks maps
 *   overflow entries to their data area offsets; totalSize is the total
 *   byte length of the TIFF structure.
 */
function calculateOffsets(ifdsToWrite) {
  let currentOffset = 8; // TIFF header size
  const ifdOffsets = [];
  const dataBlocks = [];

  for (const ifd of ifdsToWrite) {
    ifdOffsets.push(currentOffset);
    currentOffset += 2 + ifd.entries.length * 12 + 4;
  }

  for (let iIdx = 0; iIdx < ifdsToWrite.length; iIdx++) {
    const ifd = ifdsToWrite[iIdx];
    for (let eIdx = 0; eIdx < ifd.entries.length; eIdx++) {
      const entry = ifd.entries[eIdx];
      if (entry.isSubIFDPointer || entry.totalBytes <= 4) continue;
      dataBlocks.push({ ifdIdx: iIdx, entryIdx: eIdx, offset: currentOffset });
      currentOffset += entry.totalBytes;
      if (currentOffset % 2 !== 0) currentOffset++;
    }
  }

  return { ifdOffsets, dataBlocks, totalSize: currentOffset };
}

/**
 * Writes the value portion of a single 12-byte IFD entry. For sub-IFD
 * pointer entries, the value is resolved to the computed sub-IFD offset.
 * Values that fit in 4 bytes are written inline; larger values are written
 * to the data area and their offset is recorded in the entry.
 *
 * @param {Object} entry - The IFD entry to write.
 * @param {number} pos - Byte position of the entry within the output buffer.
 * @param {number} iIdx - Index of the containing IFD in the ifdsToWrite list.
 * @param {number} eIdx - Index of the entry within its IFD.
 * @param {Object} ctx - Write context containing u8, w32, subIFDFixups,
 *   ifdOffsets, and dataOffsetMap.
 */
function writeEntryValue(entry, pos, iIdx, eIdx, ctx) {
  const { u8, w32, subIFDFixups, ifdOffsets, dataOffsetMap } = ctx;
  if (entry.isSubIFDPointer) {
    const fixup = subIFDFixups.find(
      (f) => f.parentIfdIdx === iIdx && f.tagId === entry.tagId,
    );
    if (fixup) w32(pos + 8, ifdOffsets[fixup.subIfdIdx]);
  } else if (entry.totalBytes <= 4) {
    u8.set(entry.valueBytes.slice(0, 4), pos + 8);
  } else {
    const dataOff = dataOffsetMap.get(`${iIdx}:${eIdx}`);
    w32(pos + 8, dataOff);
    u8.set(entry.valueBytes.slice(0, entry.totalBytes), dataOff);
  }
}

/**
 * Creates a lookup map from "ifdIdx:entryIdx" string keys to data area byte
 * offsets. Used during IFD writing to resolve overflow value locations.
 *
 * @param {Array<{ifdIdx: number, entryIdx: number, offset: number}>} dataBlocks
 *   - The data block descriptors produced by calculateOffsets.
 * @returns {Map<string, number>} A map from "ifdIdx:entryIdx" keys to their
 *   corresponding data area offsets.
 */
function buildDataOffsetMap(dataBlocks) {
  const map = new Map();
  for (const db of dataBlocks) {
    map.set(`${db.ifdIdx}:${db.entryIdx}`, db.offset);
  }
  return map;
}

/**
 * Writes a complete IFD to the output buffer: the 2-byte entry count,
 * all 12-byte entries (tag, type, count, value), and the 4-byte next-IFD
 * pointer.
 *
 * @param {{entries: Array}} ifd - The IFD to write.
 * @param {number} iIdx - Index of this IFD in the ifdsToWrite list.
 * @param {number} ifdOffset - Byte offset in the output buffer where this
 *   IFD starts.
 * @param {number} nextIfdOffset - Byte offset of the next IFD, or 0 if this
 *   is the last IFD in the chain.
 * @param {Function} w16 - Endian-aware 16-bit write function (offset, value).
 * @param {Function} w32 - Endian-aware 32-bit write function (offset, value).
 * @param {Object} ctx - Write context passed through to writeEntryValue.
 */
function writeIFD(ifd, iIdx, ifdOffset, nextIfdOffset, w16, w32, ctx) {
  let pos = ifdOffset;
  w16(pos, ifd.entries.length);
  pos += 2;

  for (let eIdx = 0; eIdx < ifd.entries.length; eIdx++) {
    const entry = ifd.entries[eIdx];
    w16(pos, entry.tagId);
    w16(pos + 2, entry.type);
    w32(pos + 4, entry.count);
    writeEntryValue(entry, pos, iIdx, eIdx, ctx);
    pos += 12;
  }

  w32(pos, nextIfdOffset);
}

/**
 * Creates endian-aware write helpers for a DataView. The returned functions
 * handle byte-order conversion so callers can write values without tracking
 * endianness.
 *
 * @param {boolean} bigEndian - True for big-endian (Motorola) byte order,
 *   false for little-endian (Intel).
 * @param {DataView} out - The DataView to write into.
 * @returns {{w16: Function, w32: Function}} w16 writes a 16-bit unsigned
 *   integer; w32 writes a 32-bit unsigned integer. Both accept (offset, value).
 */
function createTiffWriters(bigEndian, out) {
  const le = !bigEndian;
  return {
    w16: (off, val) => out.setUint16(off, val, le),
    w32: (off, val) => out.setUint32(off, val, le),
  };
}

/**
 * Rebuilds a complete TIFF byte structure from IFD trees. Orchestrates the
 * full pipeline: collecting IFDs into a flat list, calculating byte offsets,
 * writing the TIFF header (byte order, magic number 42, IFD0 pointer), and
 * writing all IFDs together with their data areas.
 *
 * @param {boolean} bigEndian - True for big-endian (Motorola) byte order,
 *   false for little-endian (Intel).
 * @param {{entries: Array, ifdName: string}} ifd0 - The primary IFD (IFD0).
 * @param {{entries: Array, ifdName: string}|null} ifd1 - The thumbnail IFD
 *   (IFD1), or null if there is no thumbnail.
 * @returns {Uint8Array} The serialized TIFF byte structure ready to be
 *   embedded in an APP1 segment.
 */
function rebuildTiff(bigEndian, ifd0, ifd1, imageData = []) {
  const { ifdsToWrite, subIFDFixups, ifd1Idx } = collectIFDs(ifd0, ifd1);
  const {
    ifdOffsets,
    dataBlocks,
    totalSize: metadataSize,
  } = calculateOffsets(ifdsToWrite);
  let totalSize = metadataSize;
  const thumbnailBlocks = [];
  for (const { offsetEntry, blocks } of imageData) {
    const { w16, w32 } = createTiffWriters(
      bigEndian,
      new DataView(offsetEntry.valueBytes.buffer),
    );
    const short = offsetEntry.type === 3;
    blocks.forEach((bytes, index) => {
      totalSize += totalSize % 2;
      const writeOffset = short ? w16 : w32;
      writeOffset(index * (short ? 2 : 4), totalSize);
      thumbnailBlocks.push({ bytes, offset: totalSize });
      totalSize += bytes.length;
    });
  }

  if (totalSize > exifWriterJpeg.maxTiffSize) {
    throw new Error("EXIF data exceeds the JPEG segment limit.");
  }
  const buf = new ArrayBuffer(totalSize);
  const u8 = new Uint8Array(buf);
  const { w16, w32 } = createTiffWriters(bigEndian, new DataView(buf));

  w16(0, bigEndian ? 0x4d4d : 0x4949);
  w16(2, 42);
  w32(4, ifdOffsets[0]);

  const dataOffsetMap = buildDataOffsetMap(dataBlocks);
  const ctx = { u8, w32, subIFDFixups, ifdOffsets, dataOffsetMap };

  for (let iIdx = 0; iIdx < ifdsToWrite.length; iIdx++) {
    const nextIfdOffset = iIdx === 0 && ifd1Idx >= 0 ? ifdOffsets[ifd1Idx] : 0;
    writeIFD(
      ifdsToWrite[iIdx],
      iIdx,
      ifdOffsets[iIdx],
      nextIfdOffset,
      w16,
      w32,
      ctx,
    );
  }
  for (const { bytes, offset } of thumbnailBlocks) u8.set(bytes, offset);

  return new Uint8Array(buf);
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    stripAllExif,
    stripJpegMetadata,
    stripSelectedTags,
    stripGpsMetadata,
    countAllEntries,
    collectIFDs,
    calculateOffsets,
    writeEntryValue,
    buildDataOffsetMap,
    writeIFD,
    createTiffWriters,
    rebuildTiff,
  };
}
