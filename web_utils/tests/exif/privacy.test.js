const { readFileSync } = require("node:fs");
const { fileURLToPath, pathToFileURL } = require("node:url");
const { join } = require("node:path");
const { Script } = require("node:vm");
const { JSDOM } = require("jsdom");
const { createMinimalTiff } = require("../helpers/fixtures.js");
const { loadIntoGlobal } = require("../helpers/load-globals.js");
const {
  AppendedMediaError,
  createTiffBudget,
  encodeExif,
  exifTiff,
  isExif,
  readTiff,
  segments,
} = require("../../shared/utils/jpeg-metadata.js");
const {
  stripSelectedTags,
  stripGpsMetadata,
  stripJpegMetadata,
} = require("../../tools/exif/exif-writer.js");
const {
  inspectExifTags,
  parseAllExifTags,
} = require("../../tools/exif/exif-parser.js");
const { parseExifFromJpeg } = require("../../tools/watermark/exif-embed.js");

loadIntoGlobal("../../tools/exif/tag-dictionary.js");

const soi = Uint8Array.of(0xff, 0xd8);
const eoi = Uint8Array.of(0xff, 0xd9);
// Include a stuffed byte and a restart marker in the scan data.
const scan = Uint8Array.of(0xff, 0xda, 0, 2, 0x12, 0xff, 0, 0xff, 0xd0, 0x34);
const joinBytes = (...parts) => Uint8Array.from(Buffer.concat(parts));

function segment(marker, data) {
  const length = data.length + 2;
  return joinBytes(
    Uint8Array.of(0xff, marker, length >> 8, length & 0xff),
    data,
  );
}

function textSegment(marker, data) {
  return segment(marker, new TextEncoder().encode(data));
}

function jpegXtSegment(boxType, boxLength, payload, sequence = 1) {
  const header = new Uint8Array(16);
  const view = new DataView(header.buffer);
  header.set([0x4a, 0x50, 0, 1]); // JPEG XT identifier and box instance.
  view.setUint32(4, sequence);
  view.setUint32(8, boxLength);
  header.set(new TextEncoder().encode(boxType), 12);
  return segment(0xeb, joinBytes(header, payload));
}

function photoshopResource(id, data, name = "") {
  const nameBytes = new TextEncoder().encode(name);
  const value =
    typeof data === "string" ? new TextEncoder().encode(data) : data;
  const nameSize = 1 + nameBytes.length;
  const sizeOffset = 6 + nameSize + (nameSize % 2);
  const bytes = new Uint8Array(
    sizeOffset + 4 + value.length + (value.length % 2),
  );
  const view = new DataView(bytes.buffer);
  bytes.set([0x38, 0x42, 0x49, 0x4d]); // 8BIM
  view.setUint16(4, id);
  bytes[6] = nameBytes.length;
  bytes.set(nameBytes, 7);
  view.setUint32(sizeOffset, value.length);
  bytes.set(value, sizeOffset + 4);
  return bytes;
}

function photoshopSegment(...resources) {
  return segment(
    0xed,
    joinBytes(new TextEncoder().encode("Photoshop 3.0\0"), ...resources),
  );
}

function c2paStore() {
  const description = joinBytes(
    Uint8Array.of(0, 0, 0, 30),
    new TextEncoder().encode("jumd"),
    Uint8Array.of(
      0x63,
      0x32,
      0x70,
      0x61,
      0,
      0x11,
      0,
      0x10,
      0x80,
      0,
      0,
      0xaa,
      0,
      0x38,
      0x9b,
      0x71,
    ),
    Uint8Array.of(3),
    new TextEncoder().encode("c2pa\0"),
  );
  const contents = new TextEncoder().encode('{"exif:GPSLatitude":"40,0N"}');
  const json = joinBytes(
    Uint8Array.of(0, 0, 0, 8 + contents.length),
    new TextEncoder().encode("json"),
    contents,
  );
  const boxLength = 8 + description.length + json.length;
  return [
    jpegXtSegment("jumb", boxLength, description),
    jpegXtSegment("jumb", boxLength, json, 2),
  ];
}

function makeExif(letter) {
  return encodeExif(
    createMinimalTiff([
      { tag: 0x010f, type: 2, count: 2, valueBytes: [letter.charCodeAt(0), 0] },
    ]),
  );
}

function gpsExif(make, coordinate) {
  // IFD0 has a camera make and GPS pointer, followed by a GPS directory.
  const gps = createMinimalTiff([
    {
      tag: 0x0002,
      type: 5,
      count: 1,
      valueBytes: [0, 0, 0, coordinate, 0, 0, 0, 1],
    },
  ]).subarray(8);
  const ifd0 = createMinimalTiff([
    { tag: 0x010f, type: 2, count: 2, valueBytes: [make.charCodeAt(0), 0] },
    { tag: 0x8825, type: 4, count: 1, valueBytes: [0, 0, 0, 38] },
  ]);
  const tiff = joinBytes(ifd0, gps);
  new DataView(tiff.buffer).setUint32(ifd0.length + 10, ifd0.length + 18);
  return encodeExif(tiff);
}

function exifWithThumbnail(blocks, jpeg) {
  const primary = createMinimalTiff([
    { tag: 0x010f, type: 2, count: 2, valueBytes: [65, 0] },
    { tag: 0x013b, type: 2, count: 2, valueBytes: [66, 0] },
  ]);
  function longTag(tag, values) {
    const bytes = new Uint8Array(values.length * 4);
    const view = new DataView(bytes.buffer);
    values.forEach((value, index) => view.setUint32(index * 4, value));
    return { tag, type: 4, count: values.length, valueBytes: bytes };
  }

  const offsetsTag = jpeg ? 0x0201 : 0x0111;
  const lengthsTag = jpeg ? 0x0202 : 0x0117;
  const directory = createMinimalTiff([
    { tag: 0x0103, type: 3, count: 1, valueBytes: [0, jpeg ? 6 : 1] },
    longTag(
      offsetsTag,
      blocks.map(() => 0),
    ),
    longTag(
      lengthsTag,
      blocks.map(({ length }) => length),
    ),
  ]).subarray(8);
  const tiff = joinBytes(primary, directory, ...blocks);
  const view = new DataView(tiff.buffer);
  view.setUint32(primary.length - 4, primary.length);
  const offsetsValue = primary.length + 2 + 12 + 8;
  const offsetsStart =
    blocks.length === 1
      ? offsetsValue
      : view.getUint32(offsetsValue) + primary.length - 8;
  if (blocks.length > 1) {
    view.setUint32(offsetsValue, offsetsStart);
    const lengthsValue = offsetsValue + 12;
    view.setUint32(
      lengthsValue,
      view.getUint32(lengthsValue) + primary.length - 8,
    );
  }
  let offset = primary.length + directory.length;
  blocks.forEach((bytes, index) => {
    view.setUint32(offsetsStart + index * 4, offset);
    offset += bytes.length;
  });
  return encodeExif(tiff);
}

function thumbnailBlocks(bytes, jpeg) {
  const segment = [...segments(bytes)]
    .filter((segment) => isExif(bytes, segment))
    .at(-1);
  const tiff = exifTiff(bytes, segment);
  const { ifd1 } = readTiff(tiff);
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const offsets = ifd1?.entries.find(
    ({ tagId }) => tagId === (jpeg ? 0x0201 : 0x0111),
  );
  const lengths = ifd1?.entries.find(
    ({ tagId }) => tagId === (jpeg ? 0x0202 : 0x0117),
  );
  if (!offsets && !lengths) return [];
  const blocks = [];
  for (let index = 0; index < offsets.count; index++) {
    const start = view.getUint32(offsets.valueOffset + index * 4);
    const size = view.getUint32(lengths.valueOffset + index * 4);
    blocks.push(tiff.subarray(start, start + size));
  }
  return blocks;
}

describe("EXIF editor exports", () => {
  let dom;
  let downloads;
  let objectUrls;

  beforeEach(() => {
    const page = pathToFileURL(join(__dirname, "../../tools/exif/index.html"));
    dom = new JSDOM(readFileSync(page, "utf8"), { runScripts: "outside-only" });
    downloads = [];
    objectUrls = new Map();
    Object.assign(dom.window, { TextDecoder, TextEncoder, Blob });
    dom.window.URL.createObjectURL = (blob) => {
      const url = "blob:fixture-" + objectUrls.size;
      objectUrls.set(url, blob);
      return url;
    };
    dom.window.URL.revokeObjectURL = () => {};
    dom.window.HTMLAnchorElement.prototype.click = function () {
      downloads.push({ name: this.download, blob: objectUrls.get(this.href) });
    };
    for (const script of dom.window.document.querySelectorAll("script[src]")) {
      const filename = fileURLToPath(new URL(script.getAttribute("src"), page));
      new Script(readFileSync(filename, "utf8"), { filename }).runInContext(
        dom.getInternalVMContext(),
      );
    }
  });

  afterEach(() => dom.window.close());

  const byId = (id) => dom.window.document.getElementById(id);

  async function upload(jpeg) {
    const input = dom.window.document.querySelector('input[type="file"]');
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [{ name: "photo.jpg", arrayBuffer: async () => jpeg.buffer }],
    });
    input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  async function download(action) {
    byId(action).click();
    byId("btn-download").click();
    expect(downloads).toHaveLength(1);
    expect(downloads[0].name).toBe("cleaned.jpg");
    return new Uint8Array(await downloads[0].blob.arrayBuffer());
  }

  it("strips EXIF, both XMP forms, IPTC, comments and trailer data across scans", async () => {
    const xmp = textSegment(0xe1, "http://ns.adobe.com/xap/1.0/\0fixture");
    const extended = textSegment(
      0xe1,
      "http://ns.adobe.com/xmp/extension/\0fixture",
    );
    const iptc = photoshopSegment(photoshopResource(0x0404, "fixture"));
    const comment = textSegment(0xfe, "fixture comment");
    const colorProfile = textSegment(0xe2, "ICC_PROFILE\0fixture");
    await upload(
      joinBytes(
        soi,
        gpsExif("A", 40),
        xmp,
        comment,
        colorProfile,
        scan,
        iptc,
        gpsExif("B", 45),
        extended,
        scan,
        eoi,
        comment,
      ),
    );

    expect(await download("btn-strip-all")).toEqual(
      joinBytes(soi, scan, scan, eoi),
    );
    expect(byId("result-info").textContent).toContain("0 EXIF tags");
  });

  it("uses Strip GPS on XMP and IPTC even when there are no EXIF tags", async () => {
    const xmp = textSegment(0xe1, "http://ns.adobe.com/xap/1.0/\0fixture");
    const extended = textSegment(
      0xe1,
      "http://ns.adobe.com/xmp/extension/\0fixture",
    );
    const iptc = photoshopSegment(photoshopResource(0x0404, "fixture"));
    const colorProfile = textSegment(0xe2, "ICC_PROFILE\0fixture");
    await upload(
      joinBytes(soi, xmp, iptc, colorProfile, scan, extended, scan, eoi),
    );

    expect(await download("btn-strip-gps")).toEqual(
      joinBytes(soi, colorProfile, scan, scan, eoi),
    );
  });

  it("withholds the Strip GPS download for an embedded C2PA store", async () => {
    await upload(joinBytes(soi, gpsExif("A", 40), ...c2paStore(), scan, eoi));

    byId("btn-strip-gps").click();
    byId("btn-download").click();
    expect(downloads).toHaveLength(0);
    expect(byId("btn-download").style.display).toBe("none");
    expect(byId("status-msg").textContent).toContain("Content Credentials");
    expect(await download("btn-strip-all")).toEqual(joinBytes(soi, scan, eoi));
  });

  it("restores the original preview when a later cleanup is withheld", async () => {
    const original = joinBytes(
      soi,
      gpsExif("A", 40),
      ...c2paStore(),
      scan,
      eoi,
    );
    await upload(original);
    const previewBytes = async () =>
      new Uint8Array(
        await objectUrls
          .get(dom.window.document.querySelector("#preview-container img").src)
          .arrayBuffer(),
      );

    byId("btn-strip-all").click();
    expect(await previewBytes()).toEqual(joinBytes(soi, scan, eoi));
    byId("btn-strip-gps").click();
    expect(byId("btn-download").style.display).toBe("none");
    expect(await previewBytes()).toEqual(original);
  });

  it("strips GPS from a JPEG-coded JFXX thumbnail", async () => {
    const jfxx = (thumbnail) =>
      segment(
        0xe0,
        joinBytes(Uint8Array.of(0x4a, 0x46, 0x58, 0x58, 0, 0x10), thumbnail),
      );
    const colorProfile = textSegment(0xe2, "ICC_PROFILE\0fixture");
    await upload(
      joinBytes(
        soi,
        jfxx(joinBytes(soi, gpsExif("T", 40), scan, eoi)),
        colorProfile,
        scan,
        eoi,
      ),
    );

    expect(await download("btn-strip-gps")).toEqual(
      joinBytes(soi, jfxx(joinBytes(soi, scan, eoi)), colorProfile, scan, eoi),
    );
  });

  it("strips GPS from a thumbnail in an EXIF segment without a GPS directory", async () => {
    const thumbnail = joinBytes(soi, gpsExif("T", 40), scan, eoi);
    await upload(
      joinBytes(soi, exifWithThumbnail([thumbnail], true), scan, eoi),
    );

    const cleaned = await download("btn-strip-gps");

    expect(thumbnailBlocks(cleaned, true)).toEqual([joinBytes(soi, scan, eoi)]);
    expect(parseAllExifTags(cleaned).map(({ name }) => name)).toContain(
      "Artist",
    );
  });

  it.each([0x0409, 0x040c])(
    "removes a Photoshop thumbnail with its own GPS data (resource %i)",
    async (resourceId) => {
      const thumbnail = joinBytes(soi, gpsExif("T", 40), scan, eoi);
      const header = new Uint8Array(28);
      const view = new DataView(header.buffer);
      view.setUint32(0, 1); // JPEG thumbnail
      view.setUint32(4, 1); // Width
      view.setUint32(8, 1); // Height
      view.setUint32(12, 4); // Padded row size
      view.setUint32(16, 4); // Uncompressed size
      view.setUint32(20, thumbnail.length);
      view.setUint16(24, 24);
      view.setUint16(26, 1);
      const resource = photoshopResource(
        resourceId,
        joinBytes(header, thumbnail),
      );
      const path = photoshopResource(0x07d0, "path fixture", "Path");
      await upload(
        joinBytes(
          soi,
          photoshopSegment(resource.subarray(0, 25)),
          photoshopSegment(resource.subarray(25), path),
          scan,
          eoi,
        ),
      );

      expect(await download("btn-strip-gps")).toEqual(
        joinBytes(soi, photoshopSegment(path), scan, eoi),
      );
    },
  );

  it.each(["btn-strip-gps", "btn-strip-selected"])(
    "removes GPS from both EXIF segments using %s",
    async (action) => {
      await upload(
        joinBytes(soi, gpsExif("A", 40), gpsExif("B", 45), scan, eoi),
      );
      const checkboxes = [
        ...dom.window.document.querySelectorAll(".tag-checkbox"),
      ];
      expect(checkboxes).toHaveLength(4);
      for (const checkbox of checkboxes)
        checkbox.checked = checkbox.dataset.key.startsWith("GPSIFD:");

      const bytes = await download(action);
      expect(bytes).toEqual(
        joinBytes(soi, makeExif("A"), makeExif("B"), scan, eoi),
      );
      const tags = dom.window.parseAllExifTags(bytes);
      expect(tags.map(({ name, value }) => [name, value])).toEqual([
        ["Make", "A"],
        ["Make", "B"],
      ]);
    },
  );

  it("disables selective cleanup for unreadable EXIF and can still remove the whole segment", async () => {
    await upload(joinBytes(soi, encodeExif(Uint8Array.of(0, 0)), scan, eoi));
    expect(byId("btn-strip-gps").disabled).toBe(true);
    expect(byId("btn-strip-selected").disabled).toBe(true);
    expect(await download("btn-strip-all")).toEqual(joinBytes(soi, scan, eoi));
    expect(byId("result-info").textContent).toBe(
      "EXIF removed. The original tag count was unavailable.",
    );
  });

  it("shows supported fields alongside an unsupported TIFF type and offers Strip All", async () => {
    const ifd0 = createMinimalTiff([
      { tag: 0x013b, type: 2, count: 3, valueBytes: [65, 66, 0] },
      { tag: 0x014a, type: 13, count: 1, valueBytes: [0, 0, 0, 38] },
    ]);
    const subIfd = createMinimalTiff([
      { tag: 0x010f, type: 2, count: 2, valueBytes: [65, 0] },
    ]).subarray(8);
    const jpeg = joinBytes(soi, encodeExif(joinBytes(ifd0, subIfd)), scan, eoi);
    await upload(jpeg);

    expect(byId("tag-table-container").textContent).toContain("Artist");
    expect(byId("tag-table-container").textContent).toContain("AB");
    expect(byId("status-msg").textContent).toContain("unsupported types");
    expect(byId("btn-strip-gps").disabled).toBe(true);
    expect(byId("btn-strip-selected").disabled).toBe(true);
    expect(parseExifFromJpeg(jpeg)).toEqual({ artist: "AB" });
    expect(() => stripSelectedTags(jpeg, new Set(["IFD0:0x013b"]))).toThrow(
      "Unknown EXIF value type",
    );
    expect(() => stripGpsMetadata(jpeg)).toThrow("Unknown EXIF value type");
    expect(await download("btn-strip-all")).toEqual(joinBytes(soi, scan, eoi));
  });

  it("withholds the download when the JPEG marker stream is incomplete", async () => {
    await upload(joinBytes(soi, scan, eoi));
    await download("btn-strip-all");

    await upload(joinBytes(soi, scan));
    byId("btn-strip-all").click();
    byId("btn-download").click();
    expect(downloads).toHaveLength(1);
    expect(byId("btn-download").style.display).toBe("none");
    expect(byId("status-msg").textContent).toContain(
      "could not be cleaned safely",
    );
  });

  it.each(["btn-strip-selected", "btn-strip-gps"])(
    "requires consent to export a still-only copy with %s",
    async (action) => {
      const xmp = textSegment(0xe1, "http://ns.adobe.com/xap/1.0/\0container");
      const mpf = textSegment(0xe2, "MPF\0image index");
      const gainMap = textSegment(
        0xe2,
        "urn:iso:std:iso:ts:21496:-1\0gain-map info",
      );
      const colorProfile = textSegment(0xe2, "ICC_PROFILE\0fixture");
      const embeddedXmp = new TextEncoder().encode("TIFF XMP fixture");
      const exifWithXmp = encodeExif(
        createMinimalTiff([
          { tag: 0x010f, type: 2, count: 2, valueBytes: [66, 0] },
          {
            tag: 0x02bc,
            type: 1,
            count: embeddedXmp.length,
            valueBytes: embeddedXmp,
          },
        ]),
      );
      const jpeg = joinBytes(
        soi,
        gpsExif("A", 40),
        exifWithXmp,
        xmp,
        mpf,
        gainMap,
        colorProfile,
        scan,
        eoi,
        soi,
        scan,
        eoi,
      );
      await upload(jpeg);
      const choices = [false, true];
      dom.window.confirm = vi.fn(() => choices.shift());
      for (const checkbox of dom.window.document.querySelectorAll(
        ".tag-checkbox",
      )) {
        checkbox.checked = checkbox.dataset.key.startsWith("GPSIFD:");
      }

      byId(action).click();
      byId("btn-download").click();
      expect(dom.window.confirm).toHaveBeenCalledWith(
        expect.stringContaining("still-only copy"),
      );
      expect(downloads).toHaveLength(0);

      expect(await download(action)).toEqual(
        joinBytes(soi, makeExif("A"), makeExif("B"), colorProfile, scan, eoi),
      );
      expect(dom.window.confirm).toHaveBeenCalledTimes(2);
    },
  );

  it("synchronizes every checkbox for a repeated tag and exports that selection", async () => {
    await upload(joinBytes(soi, gpsExif("A", 40), gpsExif("B", 45), scan, eoi));
    const all = byId("selectAll");
    const gpsRows = [
      ...dom.window.document.querySelectorAll(
        '.tag-checkbox[data-key^="GPSIFD:"]',
      ),
    ];
    all.click();
    gpsRows[0].click();

    expect(gpsRows.map(({ checked }) => checked)).toEqual([true, true]);
    expect(all.indeterminate).toBe(true);
    const bytes = await download("btn-strip-selected");
    expect(bytes).toEqual(
      joinBytes(soi, makeExif("A"), makeExif("B"), scan, eoi),
    );
  });

  it("caps the EXIF table without limiting GPS cleanup to the displayed rows", async () => {
    const camera = makeExif("A");
    const segments = Array.from({ length: 500 }, () => camera);
    await upload(joinBytes(soi, ...segments, gpsExif("B", 45), scan, eoi));

    expect(dom.window.document.querySelectorAll(".tag-checkbox")).toHaveLength(
      500,
    );
    expect(byId("tag-summary").textContent).toContain("Display limit reached.");
    expect(await download("btn-strip-gps")).toEqual(
      joinBytes(soi, ...segments, makeExif("B"), scan, eoi),
    );
    expect(byId("result-info").textContent).toContain("display limit");
  });

  it("invalidates the download when the selection changes", async () => {
    await upload(joinBytes(soi, gpsExif("A", 40), scan, eoi));
    const strip = byId("btn-strip-selected");
    strip.click();
    expect(byId("btn-download").style.display).toBe("");
    byId("selectAll").click();
    expect(strip.disabled).toBe(true);
    expect(byId("btn-download").style.display).toBe("none");
    byId("btn-download").click();
    expect(downloads).toHaveLength(0);
    dom.window.document
      .querySelector('.tag-checkbox[data-key^="GPSIFD:"]')
      .click();
    expect(strip.disabled).toBe(false);
    expect(await download("btn-strip-selected")).toEqual(
      joinBytes(soi, makeExif("A"), scan, eoi),
    );
  });

  it("removes TIFF-embedded XMP, IPTC and Photoshop resources on GPS export", async () => {
    const valueBytes = new TextEncoder().encode("location data");
    const tiff = createMinimalTiff([
      { tag: 0x010f, type: 2, count: 2, valueBytes: [65, 0] },
      ...[0x02bc, 0x83bb, 0x8649].map((tag) => ({
        tag,
        type: 1,
        count: valueBytes.length,
        valueBytes,
      })),
    ]);
    await upload(joinBytes(soi, encodeExif(tiff), scan, eoi));
    expect(await download("btn-strip-gps")).toEqual(
      joinBytes(soi, makeExif("A"), scan, eoi),
    );
  });
});

describe("selective JPEG cleanup", () => {
  it("preserves JPEG XT boxes with types other than JUMBF", () => {
    const app11 = jpegXtSegment("test", 11, Uint8Array.of(1, 2, 3));
    const jpeg = joinBytes(soi, gpsExif("A", 40), app11, scan, eoi);

    expect(stripGpsMetadata(jpeg)).toEqual(
      joinBytes(soi, makeExif("A"), app11, scan, eoi),
    );
  });

  it("requires an explicit still-only option at the writer boundary", () => {
    const jpeg = joinBytes(soi, makeExif("A"), scan, eoi, soi, scan, eoi);
    expect(() => stripSelectedTags(jpeg, new Set(["IFD0:0x010f"]))).toThrow(
      AppendedMediaError,
    );
    expect(() => stripGpsMetadata(jpeg)).toThrow(AppendedMediaError);
  });

  it("keeps non-IPTC Photoshop resources and other APP13 data", () => {
    const path = photoshopResource(0x07d0, "path fixture", "Path");
    const iptc = photoshopResource(0x0404, "IPTC fixture");
    const digest = photoshopResource(0x0425, "digest fixture");
    const other = textSegment(0xed, "Adobe CM\0profile");
    const resources = joinBytes(iptc, path, digest);
    // Split the IPTC resource between two consecutive APP13 segments.
    const split = iptc.length - 2;
    const jpeg = joinBytes(
      soi,
      other,
      photoshopSegment(resources.subarray(0, split)),
      photoshopSegment(resources.subarray(split)),
      scan,
      eoi,
    );
    const output = stripGpsMetadata(jpeg);

    expect(output).toEqual(
      joinBytes(soi, other, photoshopSegment(path), scan, eoi),
    );
  });

  it("retains the original split for a resource that already spans markers", () => {
    const path = photoshopResource(0x07d0, "path fixture", "Path");
    const iptc = photoshopResource(0x0404, "IPTC fixture");
    const first = photoshopSegment(path.subarray(0, 18));
    const tail = path.subarray(18);
    const jpeg = joinBytes(soi, first, photoshopSegment(tail, iptc), scan, eoi);

    expect(stripGpsMetadata(jpeg)).toEqual(
      joinBytes(soi, first, photoshopSegment(tail), scan, eoi),
    );
  });

  it("rejects an incomplete Photoshop resource instead of exporting a partial edit", () => {
    const iptc = photoshopResource(0x0404, "location fixture");
    const jpeg = joinBytes(
      soi,
      photoshopSegment(iptc.subarray(0, -2)),
      scan,
      eoi,
    );

    expect(() => stripGpsMetadata(jpeg)).toThrow(
      "Invalid Photoshop resource length",
    );
  });

  it("relocates a retained JPEG thumbnail in a later EXIF segment", () => {
    const thumb = joinBytes(
      soi,
      textSegment(0xfe, "thumbnail metadata"),
      scan,
      eoi,
    );
    const jpeg = joinBytes(
      soi,
      makeExif("X"),
      exifWithThumbnail([thumb], true),
      scan,
      eoi,
    );

    const result = stripSelectedTags(jpeg, new Set(["IFD0:0x013b"]));
    expect(thumbnailBlocks(result, true)).toEqual([joinBytes(soi, scan, eoi)]);
    expect(parseAllExifTags(result).map(({ value }) => value)).toContain("A");
  });

  it("relocates each retained uncompressed thumbnail strip", () => {
    const strips = [Uint8Array.of(1, 2), Uint8Array.of(3, 4, 5, 6)];
    const jpeg = joinBytes(soi, exifWithThumbnail(strips, false), scan, eoi);

    const result = stripSelectedTags(jpeg, new Set(["IFD0:0x013b"]));
    expect(thumbnailBlocks(result, false)).toEqual(strips);
  });

  it("removes the thumbnail length when the user removes its offset", () => {
    const thumb = joinBytes(soi, scan, eoi);
    const jpeg = joinBytes(soi, exifWithThumbnail([thumb], true), scan, eoi);

    const result = stripSelectedTags(jpeg, new Set(["IFD1:0x0201"]));
    expect(thumbnailBlocks(result, true)).toEqual([]);
  });

  it("keeps the JFIF pixel aspect ratio without preserving physical resolution or its thumbnail", () => {
    const jfif = segment(
      0xe0,
      joinBytes(
        new TextEncoder().encode("JFIF\0"),
        Uint8Array.of(1, 2, 1, 0, 100, 0, 200, 1, 1, 7, 8, 9),
      ),
    );
    const jpeg = joinBytes(soi, jfif, scan, eoi);
    const stripped = stripJpegMetadata(jpeg);
    const [app0] = segments(stripped);
    const header = new DataView(
      stripped.buffer,
      stripped.byteOffset + app0.payload,
    );

    expect(header.getUint8(7)).toBe(0);
    expect(header.getUint16(8)).toBe(1);
    expect(header.getUint16(10)).toBe(2);
    expect(header.getUint16(12)).toBe(0);
    expect(stripped.subarray(app0.end)).toEqual(joinBytes(scan, eoi));
  });
});

describe("shared TIFF input validation", () => {
  it("trims only trailing NULs from watermark text", () => {
    const artist = "A" + "\0".repeat(4096) + "B";
    const valueBytes = new TextEncoder().encode(artist + "\0\0");
    const tiff = createMinimalTiff([
      { tag: 0x013b, type: 2, count: valueBytes.length, valueBytes },
      { tag: 0x8298, type: 2, count: 2, valueBytes: [0, 0] },
    ]);
    const jpeg = joinBytes(soi, encodeExif(tiff), scan, eoi);

    expect(parseExifFromJpeg(jpeg)).toEqual({ artist, copyright: "" });
  });

  it("reads shared string values while rejecting ambiguous selective writes", () => {
    const valueBytes = new TextEncoder().encode("Author\0");
    const tiff = createMinimalTiff(
      [0x013b, 0x8298].map((tag) => ({
        tag,
        type: 2,
        count: valueBytes.length,
        valueBytes,
      })),
    );
    const view = new DataView(tiff.buffer);
    const [artist, copyright] = readTiff(tiff).ifd0.entries;
    view.setUint32(copyright.entryOffset + 8, artist.valueOffset);
    const jpeg = joinBytes(soi, encodeExif(tiff), scan, eoi);
    expect(parseAllExifTags(jpeg).map(({ value }) => value)).toEqual([
      "Author",
      "Author",
    ]);
    expect(parseExifFromJpeg(jpeg)).toEqual({
      artist: "Author",
      copyright: "Author",
    });
    expect(() => stripSelectedTags(jpeg, new Set([artist.key]))).toThrow(
      "Overlapping EXIF data",
    );
  });

  it("removes GPS while leaving a later segment with shared values untouched", () => {
    const valueBytes = new TextEncoder().encode("Author\0");
    const tiff = createMinimalTiff(
      [0x013b, 0x8298].map((tag) => ({
        tag,
        type: 2,
        count: valueBytes.length,
        valueBytes,
      })),
    );
    const [artist, copyright] = readTiff(tiff).ifd0.entries;
    new DataView(tiff.buffer).setUint32(
      copyright.entryOffset + 8,
      artist.valueOffset,
    );
    const shared = encodeExif(tiff);
    const jpeg = joinBytes(soi, gpsExif("A", 40), shared, scan, eoi);

    expect(stripGpsMetadata(jpeg)).toEqual(
      joinBytes(soi, makeExif("A"), shared, scan, eoi),
    );
  });

  it("reads Exif UTF-8 fields and preserves them through other tag edits", () => {
    const title = new TextEncoder().encode("Café\0");
    const tiff = createMinimalTiff([
      { tag: 0x010f, type: 2, count: 2, valueBytes: [65, 0] },
      { tag: 0x013b, type: 129, count: title.length, valueBytes: title },
    ]);
    const jpeg = joinBytes(soi, encodeExif(tiff), scan, eoi);
    const [artist] = inspectExifTags(
      stripSelectedTags(jpeg, new Set(["IFD0:0x010f"])),
    ).tags;
    expect(artist).toMatchObject({
      name: "Artist",
      typeName: "UTF-8",
      value: "Café",
    });
    expect(parseExifFromJpeg(jpeg)).toEqual({ artist: "Café" });
  });

  it("shares the display byte allowance between EXIF segments", () => {
    const first = makeExif("A");
    const jpeg = joinBytes(soi, first, makeExif("B"), scan, eoi);
    expect(inspectExifTags(jpeg, { maxBytes: first.length })).toMatchObject({
      limited: true,
      tags: [{ value: "A" }],
    });
  });

  it("rejects a second visit to a directory and caps nesting depth", () => {
    const budget = createTiffBudget(128);
    budget.visit(8, 0);
    budget.visit(26, 1);
    expect(() => budget.visit(8, 2)).toThrow(
      "Invalid EXIF directory structure",
    );
    expect(() => budget.visit(44, 17)).toThrow(
      "Invalid EXIF directory structure",
    );
  });

  it("bounds cumulative TIFF reads separately from each value range", () => {
    const budget = createTiffBudget(16);
    for (let i = 0; i < 4; i++) budget.read(0, 16);
    expect(() => budget.read(0, 1)).toThrow("Invalid EXIF data range");
  });

  it("rejects an incomplete field in the reader, selective writer and watermark decoder", () => {
    const tiff = createMinimalTiff([
      { tag: 0x013b, type: 2, count: 6, valueBytes: [65, 66, 67, 68, 0] },
    ]);
    const jpeg = joinBytes(soi, encodeExif(tiff), scan, eoi);

    expect(() => parseAllExifTags(jpeg)).toThrow("Invalid EXIF data range");
    expect(() => stripSelectedTags(jpeg, new Set(["IFD0:0x013b"]))).toThrow(
      "Invalid EXIF data range",
    );
    expect(() => parseExifFromJpeg(jpeg)).toThrow("Invalid EXIF data range");
  });
});
