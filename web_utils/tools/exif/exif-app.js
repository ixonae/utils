renderHeader($("app-header"), { activeTool: "EXIF", basePath: "../../" });
renderFooter($("app-footer"));

let originalBytes = null;
let parsedTags = [];
let displayLimited = false;
let exifUnreadable = false;
let resultBytes = null;
let _previewUrl = null;
let uploadId = 0;

// Upload zone
createUploadZone($("upload-container"), {
  accept: "image/*",
  label: "Drop a JPEG image here or click to browse",
  onFile: handleFile,
});

/**
 * Processes an uploaded JPEG file: reads bytes, validates JPEG format,
 * parses EXIF tags, renders the tag table and summary, and shows a preview.
 * @param {File} file - The uploaded file from the upload zone.
 */
async function handleFile(file) {
  const id = ++uploadId;
  originalBytes = null;
  parsedTags = [];
  displayLimited = false;
  exifUnreadable = false;
  clearResult();
  hideMessage();
  $("actions-panel").style.display = "none";
  clearPreview();
  renderTagTable();
  updateSummary();

  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    if (id === uploadId) showMessage("Unable to read the selected file.");
    return;
  }
  if (id !== uploadId) return;

  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    showMessage("This file does not appear to be a JPEG.");
    return;
  }

  originalBytes = bytes;
  try {
    ({
      tags: parsedTags,
      limited: displayLimited,
      unsupportedTypes: exifUnreadable,
    } = inspectExifTags(bytes));
    if (exifUnreadable)
      showMessage(
        "Some EXIF fields use unsupported types. Use Strip All to remove them.",
      );
  } catch {
    exifUnreadable = true;
    showMessage(
      "Some JPEG metadata could not be read. Use Strip All to remove it.",
    );
  }

  renderTagTable();
  updateSummary();
  $("actions-panel").style.display = "";
  $("btn-strip-selected").disabled = exifUnreadable || parsedTags.length === 0;
  $("btn-strip-gps").disabled = exifUnreadable;
  showPreview(bytes, "image/jpeg");
}

/**
 * Shows a status message in the UI.
 * @param {string} text - The message text to display.
 */
function showMessage(text) {
  $("status-msg").textContent = text;
  $("status-msg").style.display = "";
}

/** Hides the status message element. */
function hideMessage() {
  $("status-msg").style.display = "none";
}

// --- Tag table rendering ---

/**
 * Renders the EXIF tag table UI with checkboxes, grouped by category
 * (Camera, Lens, Image, Date, Author, GPS, Exif, Vendor, Interop, Other).
 * Replaces the contents of the tag-table-container element.
 */
function renderTagTable() {
  const container = $("tag-table-container");

  if (parsedTags.length === 0) {
    const message = originalBytes
      ? "No EXIF tags to display"
      : "Upload a JPEG to view its EXIF data";
    container.innerHTML = '<div class="placeholder-msg">' + message + "</div>";
    return;
  }

  // Group tags
  const groups = {};
  for (const tag of parsedTags) {
    if (!groups[tag.group]) groups[tag.group] = [];
    groups[tag.group].push(tag);
  }

  // Define group display order
  const groupOrder = [
    "Camera",
    "Lens",
    "Image",
    "Date",
    "Author",
    "GPS",
    "Exif",
    "Vendor",
    "Interop",
    "Other",
  ];
  const sortedGroups = groupOrder.filter((g) => groups[g]);
  for (const g of Object.keys(groups)) {
    if (!sortedGroups.includes(g)) sortedGroups.push(g);
  }

  let html =
    '<table class="exif-table"><thead><tr><th class="exif-col-check"><input type="checkbox" id="selectAll" checked></th><th>Tag</th><th>Value</th><th class="exif-col-id">ID</th></tr></thead><tbody>';

  for (const group of sortedGroups) {
    html +=
      '<tr class="exif-group-row"><td colspan="4">' +
      escapeHtml(group) +
      "</td></tr>";

    for (const tag of groups[group]) {
      const key = tag.ifd + ":0x" + tag.tagId.toString(16).padStart(4, "0");
      const displayVal =
        tag.displayValue.length > 200
          ? tag.displayValue.slice(0, 200) + "\u2026"
          : tag.displayValue;

      html +=
        '<tr data-key="' +
        escapeHtml(key) +
        '">' +
        '<td class="exif-col-check"><input type="checkbox" class="tag-checkbox" data-key="' +
        escapeHtml(key) +
        '" checked></td>' +
        '<td class="exif-tag-name">' +
        escapeHtml(tag.name) +
        '<span class="exif-ifd-badge">' +
        escapeHtml(tag.ifd) +
        "</span></td>" +
        '<td class="exif-tag-value" title="' +
        escapeHtml(tag.displayValue) +
        '">' +
        escapeHtml(displayVal) +
        "</td>" +
        '<td class="exif-col-id exif-tag-id">0x' +
        tag.tagId.toString(16).padStart(4, "0").toUpperCase() +
        "</td>" +
        "</tr>";
    }
  }

  html += "</tbody></table>";
  container.innerHTML = html;

  const selectAll = $("selectAll");
  const checkboxes = [...container.querySelectorAll(".tag-checkbox")];
  container.querySelector("table").addEventListener("change", ({ target }) => {
    for (const checkbox of checkboxes) {
      if (target === selectAll || target.dataset.key === checkbox.dataset.key) {
        checkbox.checked = target.checked;
      }
    }
    const selected = checkboxes.filter((checkbox) => checkbox.checked).length;
    selectAll.checked = selected === checkboxes.length;
    selectAll.indeterminate = selected > 0 && selected < checkboxes.length;
    $("btn-strip-selected").disabled = exifUnreadable || selected === 0;
    clearResult();
  });
}

/**
 * Escapes HTML special characters for safe insertion into innerHTML.
 * @param {string} str - The raw string to escape.
 * @returns {string} The escaped string with &, <, >, and " replaced by HTML entities.
 */
function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Updates the tag count summary text (e.g. "42 tags found (6 GPS)").
 * Displays "No tags loaded" when parsedTags is empty.
 */
function updateSummary() {
  const summary = $("tag-summary");
  if (displayLimited) {
    summary.textContent =
      parsedTags.length + " EXIF tags shown. Display limit reached.";
    return;
  }
  if (parsedTags.length === 0) {
    summary.textContent = "No tags loaded";
    return;
  }
  if (exifUnreadable) {
    summary.textContent = parsedTags.length + " EXIF tags shown";
    return;
  }

  const gpsCount = parsedTags.filter((t) => t.group === "GPS").length;
  let text = parsedTags.length + " tags found";
  if (gpsCount > 0) text += " (" + gpsCount + " GPS)";
  summary.textContent = text;
}

// --- Actions ---
$("btn-strip-selected").addEventListener("click", function () {
  const checked = getCheckedKeys();
  if (checked.size > 0)
    applyCleanup((bytes, options) =>
      stripSelectedTags(bytes, checked, options),
    );
});

$("btn-strip-gps").addEventListener("click", function () {
  applyCleanup(stripGpsMetadata);
});

$("btn-strip-all").addEventListener("click", function () {
  applyCleanup(stripJpegMetadata);
});

/** Withdraw the cleaned export and show the original image again. */
function clearResult() {
  if (resultBytes && originalBytes) showPreview(originalBytes, "image/jpeg");
  resultBytes = null;
  $("btn-download").style.display = "none";
  $("result-info").style.display = "none";
}

function applyCleanup(cleanup) {
  if (!originalBytes) return;
  clearResult();
  try {
    let bytes;
    try {
      bytes = cleanup(originalBytes);
    } catch (error) {
      if (!(error instanceof JpegMetadata.AppendedMediaError)) throw error;
      if (
        !confirm(
          "This JPEG contains appended data, such as a video or HDR gain map. Export a still-only copy? The appended data, XMP, and multi-image metadata will be removed.",
        )
      )
        return;
      bytes = cleanup(originalBytes, { stillOnly: true });
    }
    const remaining = inspectExifTags(bytes);
    resultBytes = bytes;
    hideMessage();
    showResultInfo(remaining);
  } catch (error) {
    clearResult();
    showMessage(
      error instanceof JpegMetadata.JumbfMetadataError
        ? error.message
        : "The file could not be cleaned safely.",
    );
  }
}

$("btn-download").addEventListener("click", function () {
  if (!resultBytes) return;
  const blob = new Blob([resultBytes], { type: "image/jpeg" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "cleaned.jpg";
  a.click();
  URL.revokeObjectURL(url);
});

/**
 * Returns a Set of checked tag keys from the table checkboxes.
 * @returns {Set<string>} The set of "ifd:0xNNNN" keys for all checked checkboxes.
 */
function getCheckedKeys() {
  const keys = new Set();
  document.querySelectorAll(".tag-checkbox:checked").forEach((cb) => {
    keys.add(cb.dataset.key);
  });
  return keys;
}

/** Display EXIF counts and enable the cleaned download. */
function showResultInfo({ tags, limited }) {
  const resultInfo = $("result-info");
  resultInfo.style.display = "";
  if (exifUnreadable) {
    resultInfo.textContent =
      "EXIF removed. The original tag count was unavailable.";
  } else if (displayLimited || limited) {
    resultInfo.textContent =
      "Cleanup complete. The EXIF display limit prevents an exact tag comparison.";
  } else {
    resultInfo.innerHTML =
      "<strong>Before:</strong> " +
      parsedTags.length +
      " EXIF tags &rarr; <strong>After:</strong> " +
      tags.length +
      " EXIF tags " +
      '<span class="result-removed">(' +
      (parsedTags.length - tags.length) +
      " removed)</span>";
  }

  $("btn-download").style.display = "";
  showPreview(resultBytes, "image/jpeg");
}

/**
 * Creates and displays an image preview from raw bytes.
 * @param {Uint8Array} bytes - The raw image bytes.
 * @param {string} mime - The MIME type (e.g. 'image/jpeg').
 */
function clearPreview() {
  if (_previewUrl) URL.revokeObjectURL(_previewUrl);
  _previewUrl = null;
  $("preview-container").innerHTML = "";
}

function showPreview(bytes, mime) {
  if (_previewUrl) URL.revokeObjectURL(_previewUrl);
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  _previewUrl = url;
  const container = $("preview-container");
  container.innerHTML = "";
  const wrapper = document.createElement("div");
  wrapper.className = "canvas-wrapper";
  const img = document.createElement("img");
  img.src = url;
  img.alt = "Preview";
  wrapper.appendChild(img);
  container.appendChild(wrapper);
}
