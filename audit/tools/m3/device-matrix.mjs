// M296 M3 L4 设备×微信×基础库矩阵模板 + 验收表校验（纯函数，Node/浏览器双运行）。
//
// 依据 docs/07 §8.2 四层铁律与 §8.3 必验清单：本模板只预填结构——
// 设备/微信/基础库三维组合逐格 × 7 项 L4 检查（EV-SYS-07 项）恒为
// status='unverified'、verdict='pending'，evidence=null，不预填任何真机结论
// （与 M276 的逐款 Go/No-Go 空模板互补：那是 game×check 维度，本模块补
// device×wechat×sdk 维度）。填表只发生在真机亲验后，由后续任务用探针日志
// 逐格回填并附证据；模板本身不升级任何结论。

export const DEVICE_MATRIX_SCHEMA_VERSION = 'wx-m3-l4-device-matrix/1';

/** 7 项 L4 真机 pending 检查（与 wx-evidence-checklist.json 的
 *  evidenceGaps 中 layer=L4-real-device-only 的 EV-* 一一对应）。 */
export const L4_CHECKS = Object.freeze([
  Object.freeze({ id: 'EV-SYS-01', topic: 'wx.getSystemInfoSync 返回形态（windowWidth/pixelRatio/safeArea/statusBarHeight/platform/benchmarkLevel）', probeSection: 'system' }),
  Object.freeze({ id: 'EV-CAP-01', topic: '右上角胶囊占位实测 rect（wx.getMenuButtonBoundingClientRect）', probeSection: 'capsule' }),
  Object.freeze({ id: 'EV-WEBGL2-01', topic: 'WebGL2/强制 WebGL1 可用性（基础库 ≥2.24.0、Android 8.0.24+、iOS 高性能）', probeSection: 'gl' }),
  Object.freeze({ id: 'EV-TEXT-01', topic: '文本度量（字体盒字段、wx.getTextLineHeight 签名与耗时、行高差）', probeSection: 'text' }),
  Object.freeze({ id: 'EV-JSVM-01', topic: 'JSVM 限制（禁 eval/Function、缺 TextEncoder/Path2D、Promise 时序）', probeSection: 'jsvm' }),
  Object.freeze({ id: 'EV-IMG-01', topic: '图片链路（wx.createImage 分包路径、SVG base64、WebP 禁用、解码晚到）', probeSection: 'image' }),
  Object.freeze({ id: 'EV-GLSTATE-01', topic: '共享 GL 状态同步与纹理条带（ELEMENT_ARRAY_BUFFER null、texSubImage2D 局部更新）', probeSection: 'texture' }),
]);

export const L4_CHECK_IDS = Object.freeze(L4_CHECKS.map((c) => c.id));

const CHECK_ID_SET = new Set(L4_CHECK_IDS);
const PROBE_SECTION_SET = new Set(L4_CHECKS.map((c) => c.probeSection));

const CELL_STATUSES = new Set(['unverified', 'verified', 'failed', 'blocked', 'not-applicable']);
const CELL_VERDICTS = new Set(['pending', 'pass', 'fail', 'blocked', 'not-applicable']);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normalizeDimList(list, label) {
  if (!Array.isArray(list) || list.length === 0) {
    throw new TypeError(`buildL4DeviceMatrix: ${label} must be a non-empty array`);
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const s = typeof item === 'string' ? item.trim() : '';
    if (!s) throw new TypeError(`buildL4DeviceMatrix: ${label} entries must be non-empty strings`);
    if (seen.has(s)) throw new TypeError(`buildL4DeviceMatrix: duplicate ${label} entry "${s}"`);
    seen.add(s);
    out.push(s);
  }
  return out;
}

/** 按设备/微信/基础库三维（可选维度子集，如只给 devices+sdks）构建空矩阵。
 *  未给的维度各取单点占位 'unfilled-<dim>' 保持三维结构恒在。 */
export function buildL4DeviceMatrix(input = {}) {
  if (!isPlainObject(input)) throw new TypeError('buildL4DeviceMatrix: input must be a plain object');
  const devices = input.devices === undefined ? ['unfilled-device'] : normalizeDimList(input.devices, 'devices');
  const wechatVersions = input.wechatVersions === undefined ? ['unfilled-wechat'] : normalizeDimList(input.wechatVersions, 'wechatVersions');
  const sdkVersions = input.sdkVersions === undefined ? ['unfilled-sdk'] : normalizeDimList(input.sdkVersions, 'sdkVersions');
  const cells = [];
  for (const device of devices) {
    for (const wechatVersion of wechatVersions) {
      for (const sdkVersion of sdkVersions) {
        for (const check of L4_CHECKS) {
          cells.push({
            device,
            wechatVersion,
            sdkVersion,
            checkId: check.id,
            topic: check.topic,
            probeSection: check.probeSection,
            status: 'unverified',
            verdict: 'pending',
            evidence: null,
          });
        }
      }
    }
  }
  return {
    schemaVersion: DEVICE_MATRIX_SCHEMA_VERSION,
    generatedBy: 'audit/tools/m3/device-matrix.mjs buildL4DeviceMatrix (M296; empty template, no verdict pre-filled)',
    purpose: 'M3 L4 设备×微信×基础库矩阵模板：只提供逐格待验结构；全部恒为 unverified/pending，不升级任何结论。须在 L4 真机用 l4-probe 日志回填（docs/07 §8.2、§8.3）。',
    evidencePolicy: '按 docs/07 §8.2：L1-mock/L3 证据不得冒充 L4；回填 verified 必须附 [audit-wx-l4] 探针日志或截图路径，任一 check 未验则整体保持 pending。',
    overallVerdict: 'pending',
    dimensions: { devices, wechatVersions, sdkVersions },
    checks: L4_CHECKS.map((c) => ({ ...c })),
    cells,
    summary: {
      devices: devices.length,
      wechatVersions: wechatVersions.length,
      sdkVersions: sdkVersions.length,
      combos: devices.length * wechatVersions.length * sdkVersions.length,
      checksPerCombo: L4_CHECKS.length,
      cells: cells.length,
      verified: 0,
      failed: 0,
      pending: cells.length,
    },
  };
}

/** 校验一份（可能已回填的）矩阵结构。返回 { ok, errors: string[] }：
 *  ok=false 当任一格 status/verdict 不在枚举内、checkId/probeSection 不在
 *  7 项清单内、维度为空、或 verified/pass 格缺 evidence（fail-closed：
 *  已验格必须留痕，无证据不得标已验）。校验不改输入。 */
export function validateL4DeviceMatrix(matrix) {
  const errors = [];
  if (!isPlainObject(matrix)) return { ok: false, errors: ['matrix must be a plain object'] };
  if (matrix.schemaVersion !== DEVICE_MATRIX_SCHEMA_VERSION) {
    errors.push(`schemaVersion must be ${DEVICE_MATRIX_SCHEMA_VERSION}, got ${String(matrix.schemaVersion)}`);
  }
  const dims = matrix.dimensions;
  if (!isPlainObject(dims)) {
    errors.push('dimensions must be an object with devices/wechatVersions/sdkVersions');
  } else {
    for (const key of ['devices', 'wechatVersions', 'sdkVersions']) {
      const list = dims[key];
      if (!Array.isArray(list) || list.length === 0) errors.push(`dimensions.${key} must be a non-empty array`);
      else if (list.some((v) => typeof v !== 'string' || !v.trim())) errors.push(`dimensions.${key} entries must be non-empty strings`);
    }
  }
  if (!Array.isArray(matrix.cells)) {
    errors.push('cells must be an array');
  } else {
    matrix.cells.forEach((cell, idx) => {
      const label = `cells[${idx}]`;
      if (!isPlainObject(cell)) { errors.push(`${label} must be an object`); return; }
      if (!CHECK_ID_SET.has(cell.checkId)) errors.push(`${label}.checkId "${String(cell.checkId)}" not in L4 check list`);
      if (!PROBE_SECTION_SET.has(cell.probeSection)) errors.push(`${label}.probeSection "${String(cell.probeSection)}" not in probe sections`);
      if (!CELL_STATUSES.has(cell.status)) errors.push(`${label}.status "${String(cell.status)}" not in enum`);
      if (!CELL_VERDICTS.has(cell.verdict)) errors.push(`${label}.verdict "${String(cell.verdict)}" not in enum`);
      if ((cell.status === 'verified' || cell.verdict === 'pass') && !cell.evidence) {
        errors.push(`${label} (${cell.checkId}) is verified/pass but has no evidence`);
      }
      if (typeof cell.device !== 'string' || !cell.device) errors.push(`${label}.device must be a non-empty string`);
      if (typeof cell.wechatVersion !== 'string' || !cell.wechatVersion) errors.push(`${label}.wechatVersion must be a non-empty string`);
      if (typeof cell.sdkVersion !== 'string' || !cell.sdkVersion) errors.push(`${label}.sdkVersion must be a non-empty string`);
    });
  }
  return { ok: errors.length === 0, errors };
}

/** 汇总一份已回填矩阵的计数（纯读数，不改变 verdict）。 */
export function summarizeL4DeviceMatrix(matrix) {
  const cells = isPlainObject(matrix) && Array.isArray(matrix.cells) ? matrix.cells : [];
  let verified = 0;
  let failed = 0;
  let pending = 0;
  for (const c of cells) {
    if (c.status === 'verified') verified += 1;
    else if (c.status === 'failed' || c.verdict === 'fail') failed += 1;
    else pending += 1;
  }
  return { cells: cells.length, verified, failed, pending, overallVerdict: matrix && matrix.overallVerdict ? matrix.overallVerdict : 'pending' };
}
