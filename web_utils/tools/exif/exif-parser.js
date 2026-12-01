const exifReaderJpeg =
  typeof module !== "undefined" && module.exports
    ? require("../../shared/utils/jpeg-metadata.js")
    : JpegMetadata;
// Type names for display
const _EXIF__EXIF_TYPE_NAMES = [
  "",
  "BYTE",
  "ASCII",
  "SHORT",
  "LONG",
  "RATIONAL",
  "SBYTE",
  "UNDEFINED",
  "SSHORT",
  "SLONG",
  "SRATIONAL",
  "FLOAT",
  "DOUBLE",
];

/**
 * Find the first APP1 EXIF segment in a JPEG.
 * Returns segmentOffset and segmentLength for the full segment, plus tiffOffset.
 */
function findExifSegment(jpeg) {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;

  for (const segment of exifReaderJpeg.segments(jpeg)) {
    if (exifReaderJpeg.isExif(jpeg, segment)) {
      return {
        segmentOffset: segment.start,
        segmentLength: segment.end - segment.start,
        tiffOffset: segment.payload + 6,
      };
    }
  }
  return null;
}

/**
 * Reads a TIFF value that may be a single item or an array.
 * If count is 1, returns the single value; otherwise returns an array
 * read at the given stride.
 * @param {number} count - Number of values to read.
 * @param {number} stride - Byte distance between consecutive values.
 * @param {function(number): *} getter - Reader function that takes a byte offset and returns a value.
 * @param {number} valOffset - Starting byte offset for the first value.
 * @returns {*|Array<*>} A single value when count is 1, or an array of values.
 */
function readSingleOrArray(count, stride, getter, valOffset) {
  if (count === 1) return getter(valOffset);
  return Array.from({ length: count }, (_, i) =>
    getter(valOffset + i * stride),
  );
}

/**
 * Reads an array of TIFF rational values (numerator/denominator pairs at 8-byte stride).
 * Each rational is returned as an object with the raw numerator, denominator, and computed value.
 * @param {number} count - Number of rational values to read.
 * @param {number} valOffset - Starting byte offset of the first rational.
 * @param {function(number): number} numReader - Reader function for the numerator (4 bytes at offset).
 * @param {function(number): number} denReader - Reader function for the denominator (4 bytes at offset + 4).
 * @returns {Array<{num: number, den: number, value: number}>} Array of rational objects.
 */
function readRationals(count, valOffset, numReader, denReader) {
  return Array.from({ length: count }, (_, i) => {
    const num = numReader(valOffset + i * 8);
    const den = denReader(valOffset + i * 8 + 4);
    return { num, den, value: den ? num / den : 0 };
  });
}

/**
 * Formats a single TIFF rational value for display, with special formatting
 * for certain tag names: ExposureTime (e.g. "1/250s"), FNumber (e.g. "f/2.8"),
 * and FocalLength (e.g. "50.0mm"). Other rationals are shown as "num/den"
 * or just the numerator if the denominator is 1.
 * @param {{num: number, den: number, value: number}} r - The rational value to format.
 * @param {string} tagName - The EXIF tag name, used to select special formatting.
 * @returns {string} The formatted display string.
 */
function formatRational(r, tagName) {
  if (r.den === 1) return String(r.num);
  if (tagName === "ExposureTime" && r.num === 1) return `1/${r.den}s`;
  if (tagName === "FNumber") return `f/${r.value.toFixed(1)}`;
  if (tagName === "FocalLength") return `${r.value.toFixed(1)}mm`;
  return `${r.num}/${r.den}`;
}

/**
 * Formats TIFF UNDEFINED type values for display. Handles UserComment
 * (strips 8-byte charset prefix), ExifVersion/FlashpixVersion (decoded as text),
 * small values of 8 bytes or fewer (shown as hex), or shows a byte count for
 * larger payloads.
 * @param {Uint8Array|*} value - The raw UNDEFINED value (usually a Uint8Array).
 * @param {string} tagName - The EXIF tag name, used to select special handling.
 * @param {TextDecoder} decoder - A TextDecoder instance for converting bytes to strings.
 * @returns {string} The formatted display string.
 */
function formatUndefined(value, tagName, decoder) {
  if (!(value instanceof Uint8Array)) return String(value);
  if (tagName === "UserComment" && value.length >= 8) {
    const prefix = decoder.decode(value.slice(0, 8));
    return prefix.startsWith("ASCII")
      ? decoder.decode(value.slice(8))
      : `[${value.length} bytes]`;
  }
  if (tagName === "ExifVersion" || tagName === "FlashpixVersion") {
    return decoder.decode(value);
  }
  if (value.length <= 8) {
    return Array.from(value)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join(" ");
  }
  return `[${value.length} bytes]`;
}

// Limit decoding and table work across the entire file, independently of the writer.
function inspectExifTags(
  jpegBytes,
  { maxBytes = 256 * 1024, maxTags = 500 } = {},
) {
  const tags = [];
  let limited = false;
  let unsupportedTypes = false;
  if (jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8)
    return { tags, limited, unsupportedTypes };

  let remaining = maxBytes;
  for (const segment of exifReaderJpeg.segments(jpegBytes)) {
    if (limited || !exifReaderJpeg.isExif(jpegBytes, segment)) continue;
    const tiff = exifReaderJpeg.exifTiff(jpegBytes, segment);
    if (tiff.length > remaining || tags.length >= maxTags) {
      limited = true;
    } else {
      remaining -= tiff.length;
      const directories = exifReaderJpeg.readTiff(tiff, {
        skipUnsupportedTypes: true,
      });
      unsupportedTypes ||= directories.unsupportedTypes;
      limited = !readExifTags(tiff, directories, tags, maxTags);
    }
  }
  return { tags, limited, unsupportedTypes };
}

/** Read the visible EXIF tags. Raw offsets are relative to the TIFF header. */
function parseAllExifTags(jpegBytes) {
  return inspectExifTags(jpegBytes).tags;
}

function readExifTags(bytes, { ifd0, ifd1, littleEndian }, tags, maxTags) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const g16 = (off) => view.getUint16(off, littleEndian);
  const g32 = (off) => view.getUint32(off, littleEndian);
  const gs16 = (off) => view.getInt16(off, littleEndian);
  const gs32 = (off) => view.getInt32(off, littleEndian);
  const decoder = new TextDecoder("utf-8", { fatal: false });

  /**
   * Slices raw bytes from the JPEG at the given TIFF-relative offset.
   * @param {number} valOffset - Byte offset relative to the TIFF header start.
   * @param {number} count - Number of bytes to read.
   * @returns {Uint8Array} The sliced byte range.
   */
  function readBytes(valOffset, count) {
    return bytes.slice(valOffset, valOffset + count);
  }

  /**
   * Reads a null-terminated ASCII string from TIFF data.
   * Trailing null bytes are stripped before decoding.
   * @param {number} valOffset - Byte offset relative to the TIFF header start.
   * @param {number} count - Total number of bytes (including any null terminator).
   * @returns {string} The decoded string.
   */
  function readAscii(valOffset, count) {
    const raw = readBytes(valOffset, count);
    let end = raw.length;
    while (end > 0 && raw[end - 1] === 0) end--;
    return decoder.decode(raw.slice(0, end));
  }

  /**
   * Reads signed byte values, converting unsigned 0-255 to signed -128..127.
   * Returns a single value when count is 1, or an array otherwise.
   * @param {number} valOffset - Byte offset relative to the TIFF header start.
   * @param {number} count - Number of signed bytes to read.
   * @returns {number|Array<number>} A single signed byte or an array of signed bytes.
   */
  function readSignedBytes(valOffset, count) {
    const toSigned = (v) => (v > 127 ? v - 256 : v);
    if (count === 1) return toSigned(bytes[valOffset]);
    return Array.from(readBytes(valOffset, count), toSigned);
  }

  /**
   * Dispatches to the appropriate reader based on TIFF type ID (1-12).
   * Handles BYTE, ASCII, SHORT, LONG, RATIONAL, SBYTE, UNDEFINED, SSHORT,
   * SLONG, SRATIONAL, and falls back to raw bytes for unknown types.
   * @param {number} type - TIFF type ID (1-12).
   * @param {number} count - Number of values of the given type to read.
   * @param {number} valOffset - Byte offset where the value data begins.
   * @returns {*} The parsed value(s), whose shape depends on the type and count.
   */
  function readValue(type, count, valOffset) {
    switch (type) {
      case 1:
        return readSingleOrArray(count, 1, (off) => bytes[off], valOffset); // BYTE
      case 2:
      case exifReaderJpeg.utf8Type:
        return readAscii(valOffset, count);
      case 3:
        return readSingleOrArray(count, 2, g16, valOffset); // SHORT
      case 4:
        return readSingleOrArray(count, 4, g32, valOffset); // LONG
      case 5:
        return readRationals(count, valOffset, g32, g32); // RATIONAL
      case 6:
        return readSignedBytes(valOffset, count); // SBYTE
      case 7:
        return readBytes(valOffset, count); // UNDEFINED
      case 8:
        return readSingleOrArray(count, 2, gs16, valOffset); // SSHORT
      case 9:
        return readSingleOrArray(count, 4, gs32, valOffset); // SLONG
      case 10:
        return readRationals(count, valOffset, gs32, gs32); // SRATIONAL
      default:
        return readBytes(valOffset, count);
    }
  }

  /**
   * Converts a parsed TIFF value to a human-readable display string.
   * Delegates to specialized formatters for ASCII, UNDEFINED, and RATIONAL types,
   * and falls back to joining arrays or converting to string for other types.
   * @param {*} value - The parsed TIFF value.
   * @param {number} type - TIFF type ID.
   * @param {string} tagName - The EXIF tag name, passed through to sub-formatters.
   * @returns {string} The human-readable display string.
   */
  function formatValue(value, type, tagName) {
    if (type === 2 || type === exifReaderJpeg.utf8Type) return String(value);
    if (type === 7) return formatUndefined(value, tagName, decoder);
    if (type === 5 || type === 10) {
      if (value.length === 1) return formatRational(value[0], tagName);
      return value
        .map((r) => (r.den === 1 ? String(r.num) : `${r.num}/${r.den}`))
        .join(", ");
    }
    if (Array.isArray(value) && value.length > 20)
      return `[${value.length} values]`;
    if (Array.isArray(value)) return value.join(", ");
    return String(value);
  }

  function appendTags(directory) {
    for (const entry of directory.entries) {
      if (entry.subIFD) {
        if (!appendTags(entry.subIFD)) return false;
        continue;
      }
      if (tags.length >= maxTags) return false;
      const {
        tagId,
        type,
        count,
        valueOffset,
        entryOffset,
        totalBytes,
        ifdName,
      } = entry;
      const dictEntry = lookupTag(tagId, ifdName);
      const value = readValue(type, count, valueOffset);
      tags.push({
        tagId,
        ifd: ifdName,
        name: dictEntry?.name ?? `Tag_0x${tagId.toString(16).padStart(4, "0")}`,
        group: ifdName === "GPSIFD" ? "GPS" : (dictEntry?.group ?? "Other"),
        type,
        typeName:
          type === exifReaderJpeg.utf8Type
            ? "UTF-8"
            : _EXIF__EXIF_TYPE_NAMES[type],
        count,
        value,
        displayValue: formatValue(value, type, dictEntry?.name ?? ""),
        rawEntryOffset: entryOffset,
        rawValueOffset: valueOffset,
        rawLength: totalBytes,
      });
    }
    return true;
  }
  return appendTags(ifd0) && (!ifd1 || appendTags(ifd1));
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    findExifSegment,
    readSingleOrArray,
    readRationals,
    formatRational,
    formatUndefined,
    parseAllExifTags,
    inspectExifTags,
    _EXIF__EXIF_TYPE_SIZES: exifReaderJpeg.typeSizes,
    _EXIF__EXIF_TYPE_NAMES,
  };
}
