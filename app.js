import { BleOtaSession, MAX_IMAGE_SIZE, abortError } from './ota.js';

const $ = (id) => document.getElementById(id);

const connectBtn = $('connectBtn');
const deviceInfo = $('deviceInfo');
const fileInput = $('fileInput');
const fileInfo = $('fileInfo');
const startBtn = $('startBtn');
const cancelBtn = $('cancelBtn');
const progressBar = $('progressBar');
const percent = $('percent');
const progressText = $('progressText');
const statusEl = $('status');
const logEl = $('log');
const supportEl = $('support');

let session = null;
let selectedFile = null;
let fileCheck = null;
let uploading = false;
let abortController = null;
let transferCompleted = false;

function log(message) {
  const now = new Date();
  const ts = now.toTimeString().slice(0, 8) + '.' + String(now.getMilliseconds()).padStart(3, '0');
  logEl.textContent += `[${ts}] ${message}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

function setStatus(text, kind = '') {
  statusEl.textContent = text;
  statusEl.className = 'status' + (kind ? ` ${kind}` : '');
}

function setProgress(sent, total) {
  const pct = total > 0 ? Math.min(100, Math.floor((sent / total) * 100)) : 0;
  progressBar.style.width = `${pct}%`;
  percent.textContent = `${pct}%`;
  if (total > 0) {
    const sentMb = (sent / 1024 / 1024).toFixed(2);
    const totalMb = (total / 1024 / 1024).toFixed(2);
    progressText.textContent = `${sentMb} / ${totalMb} MB`;
  } else {
    progressText.textContent = '';
  }
}

function refreshButtons() {
  const connected = !!(session && session.connected);
  connectBtn.disabled = uploading;
  connectBtn.textContent = connected ? '重新连接' : '搜索并连接';
  const fileOk = !!(fileCheck && fileCheck.ok);
  startBtn.disabled = uploading || !connected || !fileOk;
  cancelBtn.disabled = !uploading;
  fileInput.disabled = uploading;
}

function checkImage(buffer, size) {
  if (size < 512) return { ok: false, reason: '文件太小（需要至少 512 字节）' };
  if (size >= MAX_IMAGE_SIZE) {
    return { ok: false, reason: '文件超过 app1 分区大小（0xCE0000）' };
  }
  const u = new Uint8Array(buffer);
  if (buffer.byteLength < 512) return { ok: false, reason: '无法读取镜像头' };
  if (u[0] !== 0xe9) return { ok: false, reason: '不是 ESP 应用镜像（魔数不是 0xE9）' };
  if (u[1] === 0 || u[1] > 16) return { ok: false, reason: '镜像段数无效' };
  const chipId = u[12] | (u[13] << 8);
  if (chipId !== 0x0009) return { ok: false, reason: '目标芯片不是 ESP32-S3' };
  if (u[23] !== 1) return { ok: false, reason: '镜像未追加 SHA-256（hash_appended 不为 1）' };
  const descMagic = (u[32] | (u[33] << 8) | (u[34] << 16) | (u[35] << 24)) >>> 0;
  if (descMagic !== 0xabcd5432) return { ok: false, reason: '应用描述符无效' };
  const versionBuf = u.slice(48, 80);
  const version = new TextDecoder().decode(versionBuf).split('\0')[0].trim();
  if (!version.startsWith('PIP0APP1')) {
    return { ok: false, reason: `镜像版本前缀不是 PIP0APP1（当前：${version || '空'}）` };
  }
  return { ok: true, version };
}

async function onFileChange() {
  selectedFile = fileInput.files && fileInput.files[0] ? fileInput.files[0] : null;
  fileCheck = null;
  if (!selectedFile) {
    fileInfo.textContent = '未选择文件';
    fileInfo.className = 'file-info muted';
    refreshButtons();
    return;
  }
  try {
    const head = await selectedFile.slice(0, 512).arrayBuffer();
    fileCheck = checkImage(head, selectedFile.size);
  } catch (err) {
    fileCheck = { ok: false, reason: `读取文件失败：${err.message}` };
  }
  if (fileCheck.ok) {
    const mb = (selectedFile.size / 1024 / 1024).toFixed(2);
    fileInfo.textContent = `${selectedFile.name}（${mb} MB，版本 ${fileCheck.version}）`;
    fileInfo.className = 'file-info ok';
    log(`已选择文件：${selectedFile.name}，${selectedFile.size} 字节，版本 ${fileCheck.version}`);
  } else {
    fileInfo.textContent = `无法传输：${fileCheck.reason}`;
    fileInfo.className = 'file-info bad';
    log(`文件校验失败：${fileCheck.reason}`);
  }
  refreshButtons();
}

async function onConnect() {
  if (uploading) return;
  if (session) {
    session.disconnect();
    session = null;
  }
  transferCompleted = false;
  const next = new BleOtaSession();
  next.onDisconnect = (err) => {
    deviceInfo.textContent = '未连接';
    if (uploading) {
      setStatus('与设备的连接已断开', 'error');
      log(`连接断开：${err.message}`);
    } else if (transferCompleted) {
      setStatus('传输完成，设备已重启。', 'ok');
      log('设备已断开（重启）');
    } else {
      setStatus('设备连接已断开，请重新连接');
      log('设备连接已断开');
    }
    refreshButtons();
  };
  setStatus('请在弹出的列表中选择 pipzero-s1-xxxx 设备…');
  try {
    const name = await next.connect();
    session = next;
    deviceInfo.textContent = `已连接：${name}（单包 ${next.packetSize} 字节，MTU≈${next.packetSize + 3}）`;
    if (next.packetSize <= 20) {
      setStatus('已连接设备（当前系统 MTU=23，速度受 Web Bluetooth 限制）');
      log(`已连接 ${name}，单包 20 字节（ATT MTU=23）；可尝试 Android Chrome 获得更大 MTU`);
    } else {
      setStatus('已连接设备，请选择固件并开始传输');
      log(`已连接 ${name}，写入包长 ${next.packetSize} 字节`);
    }
  } catch (err) {
    next.disconnect();
    session = null;
    deviceInfo.textContent = '未连接';
    if (err && err.name === 'NotFoundError') {
      setStatus('未选择设备');
      log('用户取消了设备选择');
    } else {
      setStatus(`连接失败：${err.message}`, 'error');
      log(`连接失败：${err.message}`);
    }
  }
  refreshButtons();
}

async function onStart() {
  if (uploading || !session || !session.connected || !selectedFile || !fileCheck || !fileCheck.ok) {
    return;
  }
  uploading = true;
  transferCompleted = false;
  abortController = new AbortController();
  refreshButtons();
  setProgress(0, selectedFile.size);
  setStatus('正在开始传输…');
  log(`开始传输 ${selectedFile.name}（${selectedFile.size} 字节）`);

  const startedAt = performance.now();
  const signal = abortController.signal;
  try {
    await session.upload(selectedFile, {
      signal,
      onDebug: (msg) => log(msg),
      onState: (state) => {
        if (state === 'uploading') {
          setStatus('正在传输固件…');
        } else if (state === 'finishing') {
          setStatus('固件已发送，等待设备确认…');
        } else if (state === 'done') {
          setStatus('传输完成！设备正在校验并写入 TF 卡，随后自动重启。', 'ok');
        }
      },
      onProgress: (sent, total) => {
        setProgress(sent, total);
        const elapsed = Math.max(0.001, (performance.now() - startedAt) / 1000);
        if (sent > 0 && sent < total) {
          const speed = sent / elapsed / 1024;
          progressText.textContent += ` · ${speed.toFixed(1)} KB/s · ${elapsed.toFixed(0)} s`;
        }
      },
    });
    transferCompleted = true;
    const elapsed = (performance.now() - startedAt) / 1000;
    log(`传输完成，耗时 ${elapsed.toFixed(1)} 秒`);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      setStatus('已取消传输', 'error');
      log('用户取消传输，通知设备停止…');
    } else {
      setStatus(`传输失败：${err.message}`, 'error');
      log(`传输失败：${err.message}`);
    }
    if (session && session.connected) {
      try {
        await session.stop(undefined, 3000);
      } catch (_) {
        // ignore
      }
      session.disconnect();
    }
    session = null;
    deviceInfo.textContent = '未连接';
  } finally {
    uploading = false;
    abortController = null;
    refreshButtons();
  }
}

function onCancel() {
  if (uploading && abortController) {
    abortController.abort(abortError());
  }
}

function init() {
  const hasBluetooth = 'bluetooth' in navigator;
  const secure = window.isSecureContext;
  if (!hasBluetooth || !secure) {
    supportEl.classList.remove('hidden');
    supportEl.textContent = !secure
      ? '当前页面不是安全上下文（需要 HTTPS 或 localhost），Web Bluetooth 不可用。'
      : '当前浏览器不支持 Web Bluetooth。请使用桌面 Chrome/Edge 或 Android Chrome；iOS 可尝试 Bluefy 浏览器。';
    connectBtn.disabled = true;
  }
  connectBtn.addEventListener('click', onConnect);
  fileInput.addEventListener('change', onFileChange);
  startBtn.addEventListener('click', onStart);
  cancelBtn.addEventListener('click', onCancel);
  refreshButtons();
}

init();
