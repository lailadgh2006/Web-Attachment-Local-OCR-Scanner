const MAX_FILE_BYTES = 15 * 1024 * 1024;
const STORAGE_KEY_KEYWORDS = "ocr_scanner_keywords_v1";

// Tùy biến bộ chọn DOM theo từng hệ thống web khi tái sử dụng
const DOM_CONFIG = {
  candidateSelector: "[data-file-id], [data-group-id], [data-type], a[href]",
  groupContainerSelector: "tr, .row, .item, .group-row, [data-group-id]",
  statusLinkSelector: "a[data-action=\"view-status\"], a.status-link",
  statusOnclickToken: "onXemTrangThai",
  downloadFnName: "downloadFile"
};

const state = {
  records: [],
  fileDetails: []
};

const el = {
  ocrBadge: document.getElementById("ocrBadge"),
  txtKeywords: document.getElementById("txtKeywords"),
  btnCheckOcr: document.getElementById("btnCheckOcr"),
  btnScan: document.getElementById("btnScan"),
  btnExport: document.getElementById("btnExport"),
  chkOnlyMatched: document.getElementById("chkOnlyMatched"),
  status: document.getElementById("status"),
  statTotal: document.getElementById("statTotal"),
  statMatched: document.getElementById("statMatched"),
  statFiles: document.getElementById("statFiles"),
  log: document.getElementById("log")
};

function appendLog(msg) {
  const now = new Date().toLocaleTimeString("vi-VN");
  el.log.textContent += `[${now}] ${msg}\n`;
  el.log.scrollTop = el.log.scrollHeight;
}

function setStatus(msg) {
  el.status.textContent = msg;
}

function normalizeText(str) {
  return (str || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function parseKeywords() {
  const raw = (el.txtKeywords && el.txtKeywords.value) || "";
  return raw
    .split(",")
    .map((s) => normalizeText(s.trim()))
    .filter(Boolean);
}

function matchKeywords(text, keywords) {
  if (!keywords.length) return [];
  const norm = normalizeText(text);
  return keywords.filter((kw) => norm.includes(kw));
}

function getFilteredData() {
  const onlyMatched = Boolean(el.chkOnlyMatched && el.chkOnlyMatched.checked);
  const filteredRecords = onlyMatched
    ? state.records.filter((r) => r.matchedCount > 0)
    : state.records;

  const allowedGroupIds = new Set(filteredRecords.map((r) => r.groupId));
  const filteredDetails = onlyMatched
    ? state.fileDetails.filter((d) => allowedGroupIds.has(d.groupId))
    : state.fileDetails;

  return { onlyMatched, filteredRecords, filteredDetails };
}

function updateStats() {
  const total = state.records.length;
  const matched = state.records.filter((r) => r.matchedCount > 0).length;
  const { filteredDetails } = getFilteredData();
  el.statTotal.textContent = String(total);
  el.statMatched.textContent = String(matched);
  el.statFiles.textContent = String(filteredDetails.length);
  el.btnExport.disabled = state.records.length === 0;
}

async function checkOcrHealth() {
  setStatus("Đang kiểm tra kết nối OCR tại http://127.0.0.1:8765 ...");
  try {
    const res = await chrome.runtime.sendMessage({ type: "OCR_CHECK_HEALTH" });
    if (res && res.ok && res.data) {
      const hasTess = res.data.tesseract_found !== false;
      el.ocrBadge.textContent = hasTess ? "OCR: Online" : "OCR: Thiếu Tesseract";
      el.ocrBadge.className = hasTess ? "badge ok" : "badge err";
      setStatus(
        hasTess
          ? "OCR server đang hoạt động bình thường."
          : "OCR server chạy nhưng chưa tìm thấy tesseract.exe."
      );
      appendLog(`OCR Health: ${JSON.stringify(res.data)}`);
      return hasTess;
    }
    el.ocrBadge.textContent = "OCR: Offline";
    el.ocrBadge.className = "badge err";
    setStatus("Không kết nối được OCR server (127.0.0.1:8765). Hãy chạy CHAY_OCR.bat.");
    appendLog(`OCR Health lỗi: ${res ? res.error : "unknown"}`);
    return false;
  } catch (err) {
    el.ocrBadge.textContent = "OCR: Lỗi";
    el.ocrBadge.className = "badge err";
    setStatus(`Lỗi kiểm tra OCR: ${err.message}`);
    return false;
  }
}

async function collectFromActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) {
    throw new Error("Không tìm thấy tab đang mở.");
  }

  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "MAIN",
    func: async (maxBytes, cfg) => {
      function getRowStatus(container, groupId) {
        if (!container) return "";
        const links = Array.from(container.querySelectorAll(cfg.statusLinkSelector));
        for (const a of links) {
          const onclickStr = a.getAttribute("onclick") || "";
          const dsGroup = (a.dataset && (a.dataset.groupid || a.dataset.groupId || a.dataset.mahso)) || "";
          if (onclickStr.includes(cfg.statusOnclickToken) || a.dataset.statusTrigger === "1") {
            if (!groupId || !dsGroup || dsGroup === groupId) {
              return (a.textContent || a.getAttribute("title") || "").trim();
            }
          }
        }
        return "";
      }

      function blobToDataUrl(blob) {
        return new Promise((resolve, reject) => {
          if (!blob) return reject(new Error("Blob rỗng"));
          if (blob.size > maxBytes) {
            return reject(new Error(`File vượt giới hạn ${Math.round(maxBytes / 1048576)}MB`));
          }
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error || new Error("Lỗi đọc Blob"));
          reader.readAsDataURL(blob);
        });
      }

      const createdBlobUrls = [];
      const origCreateObjectURL = URL.createObjectURL.bind(URL);
      URL.createObjectURL = function (obj) {
        const u = origCreateObjectURL(obj);
        if (obj instanceof Blob) {
          createdBlobUrls.push({ url: u, blob: obj });
        }
        return u;
      };

      const candidateNodes = Array.from(document.querySelectorAll(cfg.candidateSelector));
      const seenKeys = new Set();
      const items = [];

      try {
        for (const node of candidateNodes) {
          const ds = node.dataset || {};
          const href = node.getAttribute("href") || "";
          const onclickAttr = node.getAttribute("onclick") || "";
          const fileId = ds.fileid || ds.fileId || ds.matep || ds.maTep || "";
          const hasFileDataset = Boolean(fileId || ds.type || onclickAttr.includes(cfg.downloadFnName));
          const isDirectDoc = /\.(png|jpe?g|webp|bmp|tif?f|pdf)(\?.*)?$/i.test(href);

          if (!hasFileDataset && !isDirectDoc) continue;

          const rowEl = node.closest(cfg.groupContainerSelector) || document;
          const rowDs = rowEl.dataset || {};
          const groupId =
            ds.groupid ||
            ds.groupId ||
            ds.mahso ||
            ds.maHoSo ||
            rowDs.groupid ||
            rowDs.groupId ||
            rowDs.mahso ||
            rowDs.maHoSo ||
            "DEFAULT_GROUP";

          const fileName =
            ds.filename ||
            ds.tenfile ||
            (node.textContent || "").trim() ||
            href.split("/").pop() ||
            "attachment";

          const dedupKey = `${groupId}||${fileId}||${fileName}`;
          if (seenKeys.has(dedupKey)) continue;
          seenKeys.add(dedupKey);

          const rowStatus = getRowStatus(rowEl, groupId);
          let dataUrl = "";
          let fetchNote = "";

          const dlFn = window[cfg.downloadFnName];
          if (typeof dlFn === "function" && (fileId || groupId || ds.type)) {
            const beforeCount = createdBlobUrls.length;
            try {
              const ret = await dlFn({ ...ds });
              if (ret instanceof Blob) {
                dataUrl = await blobToDataUrl(ret);
              } else if (typeof ret === "string") {
                if (ret.startsWith("data:")) {
                  dataUrl = ret;
                } else if (ret.startsWith("blob:")) {
                  const found = createdBlobUrls.find((x) => x.url === ret);
                  if (found) dataUrl = await blobToDataUrl(found.blob);
                }
              }
              if (!dataUrl && createdBlobUrls.length > beforeCount) {
                const latest = createdBlobUrls[createdBlobUrls.length - 1];
                dataUrl = await blobToDataUrl(latest.blob);
              }
            } catch (e) {
              fetchNote = `downloadFn lỗi: ${e.message}`;
            }
          }

          if (!dataUrl && href && !href.startsWith("javascript:")) {
            try {
              const absUrl = new URL(href, window.location.origin);
              if (absUrl.origin === window.location.origin) {
                const resp = await fetch(absUrl.toString(), { credentials: "include" });
                if (resp.ok) {
                  const blob = await resp.blob();
                  const ct = (blob.type || "").toLowerCase();
                  if (ct.includes("text/html")) {
                    fetchNote = "URL trả về HTML (chưa đăng nhập hoặc hết phiên)";
                  } else {
                    dataUrl = await blobToDataUrl(blob);
                  }
                } else {
                  fetchNote = `HTTP ${resp.status}`;
                }
              } else {
                fetchNote = "Bỏ qua liên kết khác origin";
              }
            } catch (e) {
              fetchNote = fetchNote || `Fetch lỗi: ${e.message}`;
            }
          }

          items.push({
            groupId,
            fileId,
            rowStatus,
            fileName,
            dataUrl,
            fetchNote
          });
        }
      } finally {
        URL.createObjectURL = origCreateObjectURL;
      }

      return {
        pageTitle: document.title,
        items
      };
    },
    args: [MAX_FILE_BYTES, DOM_CONFIG]
  });

  return results && results[0] && results[0].result ? results[0].result : { items: [] };
}

async function runScanAndOcr() {
  el.btnScan.disabled = true;
  el.btnExport.disabled = true;
  state.records = [];
  state.fileDetails = [];
  updateStats();

  const keywords = parseKeywords();
  if (chrome.storage && chrome.storage.local && el.txtKeywords) {
    chrome.storage.local.set({ [STORAGE_KEY_KEYWORDS]: el.txtKeywords.value }).catch(() => {});
  }

  try {
    setStatus("Đang thu thập danh sách nhóm và tệp trên trang...");
    const pageData = await collectFromActiveTab();
    const rawItems = pageData.items || [];
    appendLog(`Thu được ${rawItems.length} tệp/mục sau khi khử trùng lặp.`);

    const grouped = new Map();

    for (let i = 0; i < rawItems.length; i++) {
      const item = rawItems[i];
      setStatus(`Đang xử lý OCR (${i + 1}/${rawItems.length}): ${item.fileName}`);

      let ocrText = "";
      let ocrStatus = item.fetchNote || "Chưa thu được dữ liệu tệp";

      if (item.dataUrl) {
        const resp = await chrome.runtime.sendMessage({
          type: "OCR_RECOGNIZE",
          payload: {
            filename: item.fileName,
            data_url: item.dataUrl
          }
        });

        if (resp && resp.ok && resp.data) {
          ocrText = resp.data.text || "";
          ocrStatus = resp.data.error ? `Lỗi OCR: ${resp.data.error}` : "OCR thành công";
        } else {
          ocrStatus = `Không gọi được OCR: ${resp ? resp.error : "unknown"}`;
        }
      }

      const ocrSucceeded = ocrStatus.startsWith("OCR thành công");
      const matchedKws = ocrSucceeded ? matchKeywords(ocrText, keywords) : [];
      const hasKwFilter = keywords.length > 0;

      const matchLabel = !ocrSucceeded
        ? "Chưa OCR được"
        : !hasKwFilter
        ? "Đã trích xuất (không lọc từ khóa)"
        : matchedKws.length
        ? matchedKws.join(", ")
        : "Không khớp";

      const detailRow = {
        groupId: item.groupId,
        fileId: item.fileId,
        fileName: item.fileName,
        rowStatus: item.rowStatus || "",
        matchedKeywords: matchLabel,
        isMatched: matchedKws.length > 0,
        ocrStatus,
        excerpt: ocrText.replace(/\s+/g, " ").trim().slice(0, 300)
      };
      state.fileDetails.push(detailRow);

      if (!grouped.has(item.groupId)) {
        grouped.set(item.groupId, {
          groupId: item.groupId,
          rowStatus: detailRow.rowStatus,
          fileCount: 0,
          matchedCount: 0,
          unreadableCount: 0,
          allMatchedKeywords: new Set(),
          notes: []
        });
      }

      const rec = grouped.get(item.groupId);
      rec.fileCount += 1;
      if (detailRow.rowStatus && !rec.rowStatus) {
        rec.rowStatus = detailRow.rowStatus;
      }
      if (matchedKws.length > 0) {
        rec.matchedCount += 1;
        matchedKws.forEach((kw) => rec.allMatchedKeywords.add(kw));
      }
      if (!ocrSucceeded) {
        rec.unreadableCount += 1;
        rec.notes.push(`${item.fileName}: ${ocrStatus}`);
      }
    }

    state.records = Array.from(grouped.values()).map((r) => {
      const kwList = Array.from(r.allMatchedKeywords);
      let summaryLabel = "Không khớp từ khóa";
      let baseNote = "Không có tệp nào khớp từ khóa đã nhập";

      if (!keywords.length) {
        summaryLabel = r.unreadableCount > 0 ? "Có tệp lỗi OCR" : "Đã OCR";
        baseNote = r.unreadableCount > 0 ? "Có tệp chưa thu/OCR được" : "Đã trích xuất văn bản OCR";
      } else if (kwList.length > 0) {
        summaryLabel = kwList.join(", ");
        baseNote = `Khớp từ khóa (${r.matchedCount} tệp): ${kwList.join(", ")}`;
      } else if (r.unreadableCount > 0) {
        summaryLabel = "Chưa OCR đủ tệp";
        baseNote = "Có tệp chưa thu/OCR được; chưa xác nhận khớp từ khóa";
      }

      const fullNote = r.notes.length ? `${baseNote} | ${r.notes.join(" ; ")}` : baseNote;

      return {
        groupId: r.groupId,
        rowStatus: r.rowStatus,
        fileCount: r.fileCount,
        matchedCount: r.matchedCount,
        matchedKeywords: summaryLabel,
        note: fullNote
      };
    });

    updateStats();
    setStatus(`Hoàn tất! Đã quét ${state.records.length} nhóm và ${state.fileDetails.length} tệp.`);
    appendLog(`Xong: ${state.records.length} nhóm, ${state.fileDetails.length} tệp.`);
  } catch (err) {
    setStatus(`Lỗi khi quét: ${err.message}`);
    appendLog(`Lỗi: ${err.message}`);
  } finally {
    el.btnScan.disabled = false;
  }
}

function escapeXml(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildWorksheetXml(sheetName, headers, rows) {
  const allRows = [headers, ...rows];
  const xmlRows = allRows
    .map((cells) => {
      const xmlCells = cells
        .map((c) => {
          const isNum = typeof c === "number" && Number.isFinite(c);
          const typeAttr = isNum ? ' ss:Type="Number"' : ' ss:Type="String"';
          return `<Cell><Data${typeAttr}>${escapeXml(c)}</Data></Cell>`;
        })
        .join("");
      return `<Row>${xmlCells}</Row>`;
    })
    .join("");

  return `<Worksheet ss:Name="${escapeXml(sheetName)}"><Table>${xmlRows}</Table></Worksheet>`;
}

function exportExcel() {
  const { filteredRecords, filteredDetails } = getFilteredData();

  const summaryHeaders = [
    "Ma_nhom",
    "Trang_thai",
    "So_luong_tep",
    "So_tep_khop",
    "Tu_khoa_khop",
    "Ghi_chu"
  ];

  const summaryRows = filteredRecords.map((r) => [
    r.groupId,
    r.rowStatus,
    r.fileCount,
    r.matchedCount,
    r.matchedKeywords,
    r.note
  ]);

  const detailHeaders = [
    "Ma_nhom",
    "Ma_tep",
    "Ten_file",
    "Trang_thai",
    "Tu_khoa_khop",
    "Trang_thai_OCR",
    "Trich_doan_OCR"
  ];

  const detailRows = filteredDetails.map((d) => [
    d.groupId,
    d.fileId,
    d.fileName,
    d.rowStatus,
    d.matchedKeywords,
    d.ocrStatus,
    d.excerpt
  ]);

  const sheet1Xml = buildWorksheetXml("Tong_hop", summaryHeaders, summaryRows);
  const sheet2Xml = buildWorksheetXml("Chi_tiet_tep", detailHeaders, detailRows);

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<?mso-application progid="Excel.Sheet"?>\n` +
    `<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"\n` +
    ` xmlns:o="urn:schemas-microsoft-com:office:office"\n` +
    ` xmlns:x="urn:schemas-microsoft-com:office:excel"\n` +
    ` xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">\n` +
    `${sheet1Xml}\n${sheet2Xml}\n</Workbook>`;

  const blob = new Blob([workbookXml], { type: "application/vnd.ms-excel;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const stamp = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `Ocr_Scan_${stamp}.xls`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);

  setStatus("Đã xuất Excel gồm 2 sheet: Tong_hop và Chi_tiet_tep.");
  appendLog(`Xuất xong ${filteredRecords.length} nhóm, ${filteredDetails.length} dòng chi tiết.`);
}

if (chrome.storage && chrome.storage.local && el.txtKeywords) {
  chrome.storage.local.get([STORAGE_KEY_KEYWORDS]).then((res) => {
    if (res && typeof res[STORAGE_KEY_KEYWORDS] === "string") {
      el.txtKeywords.value = res[STORAGE_KEY_KEYWORDS];
    }
  }).catch(() => {});
}

el.btnCheckOcr.addEventListener("click", checkOcrHealth);
el.btnScan.addEventListener("click", runScanAndOcr);
el.btnExport.addEventListener("click", exportExcel);
if (el.chkOnlyMatched) {
  el.chkOnlyMatched.addEventListener("change", updateStats);
}

updateStats();
checkOcrHealth();
