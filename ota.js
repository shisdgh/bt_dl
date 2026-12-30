/*
 * Espressif BLE OTA protocol (0x8018 service) over Web Bluetooth.
 * Wire format matches espressif/ble_ota 0.1.18 and the official Android app.
 */

export const UUID = {
  service: '00008018-0000-1000-8000-00805f9b34fb',
  recv: '00008020-0000-1000-8000-00805f9b34fb',
  progress: '00008021-0000-1000-8000-00805f9b34fb',
  command: '00008022-0000-1000-8000-00805f9b34fb',
  customer: '00008023-0000-1000-8000-00805f9b34fb',
};

export const SECTOR_SIZE = 4096;
export const MAX_IMAGE_SIZE = 0xce0000; // app1 partition size

export const CMD = {
  start: 0x0001,
  stop: 0x0002,
  ack: 0x0003,
};

export const FW_STATUS = {
  ok: 0x0000,
  crc: 0x0001,
  sector: 0x0002,
  length: 0x0003,
};

export function abortError() {
  const err = new Error('已取消');
  err.name = 'AbortError';
  return err;
}

/** CRC16-CCITT, polynomial 0x1021, init 0 (same as EspCRC16.java). */
export function crc16Ccitt(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= (bytes[i] & 0xff) << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function u16le(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8)) & 0xffff;
}

export function buildCommand(commandId, payload = []) {
  const packet = new Uint8Array(20);
  packet[0] = commandId & 0xff;
  packet[1] = (commandId >> 8) & 0xff;
  for (let i = 0; i < payload.length && i < 16; i++) {
    packet[2 + i] = payload[i] & 0xff;
  }
  const crc = crc16Ccitt(packet.subarray(0, 18));
  packet[18] = crc & 0xff;
  packet[19] = (crc >> 8) & 0xff;
  return packet;
}

export function parseCommandAck(bytes) {
  if (bytes.length < 20) {
    return null;
  }
  const crc = u16le(bytes, 18);
  if (crc !== crc16Ccitt(bytes.subarray(0, 18))) {
    return null;
  }
  const id = u16le(bytes, 0);
  if (id !== CMD.ack) {
    return null;
  }
  return { ackId: u16le(bytes, 2), status: u16le(bytes, 4) };
}

export function parseSectorAck(bytes) {
  if (bytes.length < 6) {
    return null;
  }
  if (bytes.length >= 20) {
    const crc = u16le(bytes, 18);
    if (crc !== crc16Ccitt(bytes.subarray(0, 18))) {
      return null;
    }
  }
  return {
    sector: u16le(bytes, 0),
    status: u16le(bytes, 2),
    nextSector: u16le(bytes, 4),
  };
}

/**
 * Split one 4 KB sector into BLE OTA packets.
 * Each packet is [sector u16 LE][seq u8][payload]; the final packet uses
 * seq 0xFF and appends CRC16(sector) LE after the data.
 */
export function buildSectorPackets(sectorIndex, sectorBytes, packetSize) {
  const maxPayload = Math.min(Math.max(packetSize, 7), 512) - 3;
  if (maxPayload < 5) {
    throw new Error('BLE 单包长度过小');
  }
  const crc = crc16Ccitt(sectorBytes);
  const packets = [];
  let offset = 0;
  let seq = 0;

  while (offset < sectorBytes.length) {
    const remaining = sectorBytes.length - offset;
    let take;
    let last = false;

    if (remaining <= maxPayload - 2) {
      take = remaining;
      last = true;
    } else if (remaining <= maxPayload) {
      // Reserve two bytes so the trailer fits in the final packet.
      take = remaining - 2;
    } else {
      take = maxPayload;
    }
    if (take <= 0) {
      throw new Error('无法构造固件包');
    }

    const packet = new Uint8Array(3 + take + (last ? 2 : 0));
    packet[0] = sectorIndex & 0xff;
    packet[1] = (sectorIndex >> 8) & 0xff;
    packet[2] = last ? 0xff : seq;
    packet.set(sectorBytes.subarray(offset, offset + take), 3);
    if (last) {
      packet[3 + take] = crc & 0xff;
      packet[3 + take + 1] = (crc >> 8) & 0xff;
    }
    packets.push(packet);
    offset += take;
    if (!last) {
      seq = (seq + 1) & 0xff;
    }
  }
  return packets;
}

class NotificationQueue {
  constructor(name) {
    this.name = name;
    this.items = [];
    this.waiters = [];
    this.closed = null;
  }

  push(item) {
    for (let i = 0; i < this.waiters.length; i++) {
      const waiter = this.waiters[i];
      let match = false;
      try {
        match = waiter.predicate(item);
      } catch (_) {
        match = false;
      }
      if (match) {
        this.waiters.splice(i, 1);
        waiter.cleanup();
        waiter.resolve(item);
        return;
      }
    }
    if (this.items.length >= 64) {
      this.items.shift();
    }
    this.items.push(item);
  }

  clear() {
    this.items.length = 0;
  }

  close(err) {
    this.closed = err;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter.cleanup();
      waiter.reject(err);
    }
  }

  wait(predicate, timeoutMs, signal) {
    if (this.closed) {
      return Promise.reject(this.closed);
    }
    for (let i = 0; i < this.items.length; i++) {
      let match = false;
      try {
        match = predicate(this.items[i]);
      } catch (_) {
        match = false;
      }
      if (match) {
        const [item] = this.items.splice(i, 1);
        return Promise.resolve(item);
      }
    }

    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: null, abort: null, cleanup: null };
      waiter.cleanup = () => {
        if (waiter.timer !== null) {
          clearTimeout(waiter.timer);
          waiter.timer = null;
        }
        if (waiter.abort !== null && signal) {
          signal.removeEventListener('abort', waiter.abort);
        }
      };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) {
            this.waiters.splice(idx, 1);
          }
          waiter.cleanup();
          reject(new Error(`${this.name} 等待超时`));
        }, timeoutMs);
      }
      if (signal) {
        waiter.abort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) {
            this.waiters.splice(idx, 1);
          }
          waiter.cleanup();
          reject(abortError());
        };
        if (signal.aborted) {
          waiter.abort();
          return;
        }
        signal.addEventListener('abort', waiter.abort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }
}

function copyDataView(value) {
  return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
}

export class BleOtaSession {
  constructor() {
    this.device = null;
    this.gatt = null;
    this.chars = null;
    this.packetSize = 244;
    this.useNoRsp = false;
    this.canPipeline = false;
    this.pipelineError = '';
    this.lastTiming = null;
    this.cmdQueue = new NotificationQueue('命令 ACK');
    this.fwQueue = new NotificationQueue('扇区 ACK');
    this.onDisconnect = null;
    this._disconnected = false;
    this._handleDisconnect = this._handleDisconnect.bind(this);
  }

  get connected() {
    return !!this.device && !!this.device.gatt && this.device.gatt.connected;
  }

  _handleDisconnect() {
    this._disconnected = true;
    const err = new Error('设备连接已断开');
    this.cmdQueue.close(err);
    this.fwQueue.close(err);
    if (typeof this.onDisconnect === 'function') {
      const cb = this.onDisconnect;
      this.onDisconnect = null;
      cb(err);
    }
  }

  async connect() {
    if (!navigator.bluetooth) {
      throw new Error('此浏览器不支持 Web Bluetooth');
    }
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'pipzero-s1-' }],
      optionalServices: [UUID.service],
    });
    this.device = device;
    this._disconnected = false;
    this.cmdQueue.closed = null;
    this.fwQueue.closed = null;
    this.cmdQueue.clear();
    this.fwQueue.clear();
    device.addEventListener('gattserverdisconnected', this._handleDisconnect);

    const gatt = await device.gatt.connect();
    this.gatt = gatt;
    const service = await gatt.getPrimaryService(UUID.service);
    const chars = {
      recv: await service.getCharacteristic(UUID.recv),
      progress: await service.getCharacteristic(UUID.progress),
      command: await service.getCharacteristic(UUID.command),
      customer: await service.getCharacteristic(UUID.customer),
    };
    this.chars = chars;
    this.useNoRsp = !!(chars.recv.properties &&
      chars.recv.properties.writeWithoutResponse &&
      typeof chars.recv.writeValueWithoutResponse === 'function');

    chars.recv.addEventListener('characteristicvaluechanged', (e) => {
      this.fwQueue.push(copyDataView(e.target.value));
    });
    chars.command.addEventListener('characteristicvaluechanged', (e) => {
      this.cmdQueue.push(copyDataView(e.target.value));
    });

    // Same order as the official Android client: enable indications on all
    // four characteristics before sending any command.
    await chars.recv.startNotifications();
    await chars.progress.startNotifications();
    await chars.command.startNotifications();
    await chars.customer.startNotifications();

    await this._probePacketSize();
    return device.name || 'pipzero-s1-????';
  }

  async _write(char, data) {
    if (typeof char.writeValueWithResponse === 'function') {
      return char.writeValueWithResponse(data);
    }
    return char.writeValue(data);
  }

  async _probePacketSize() {
    if (!this.useNoRsp) {
      // Old device firmware: only write-with-response is available. Prefer
      // the reported MTU; otherwise assume 244 and fall back to 20.
      let preferred = 244;
      const maxSize = this.gatt.maxWriteWithoutResponseSize;
      if (typeof maxSize === 'number' && maxSize > 0) {
        preferred = Math.min(Math.max(maxSize, 20), 512);
      }
      preferred = Math.min(preferred, 512);
      if (preferred <= 20) {
        this.packetSize = 20;
        return;
      }
      try {
        await this._write(this.chars.customer, new Uint8Array(preferred));
        this.packetSize = preferred;
      } catch (_) {
        this.packetSize = 20;
      }
      return;
    }

    // Fast path: write without response. The payload must fit in one ATT
    // write command, i.e. ATT_MTU - 3 bytes.
    // Windows Web Bluetooth pays a similar per-GATT-write cost whether the
    // write is 244 or 512 bytes, so use the largest allowed write (512).
    const maxSize = this.gatt.maxWriteWithoutResponseSize;
    if (typeof maxSize === 'number' && maxSize >= 20) {
      this.packetSize = Math.min(maxSize, 512);
      return;
    }
    const candidates = [512, 500, 247, 244, 185, 128, 64, 20];
    for (const size of candidates) {
      try {
        await this.chars.customer.writeValueWithoutResponse(new Uint8Array(size));
        this.packetSize = size;
        break;
      } catch (_) {
        // try the next smaller size
      }
    }
    if (!this.packetSize || this.packetSize > 512) {
      this.packetSize = 20;
    }

    // Chromium on Windows serialises GATT operations per characteristic
    // (a second concurrent write fails with "GATT operation already in
    // progress"), so keep one write in flight.
    this.canPipeline = false;
    this.pipelineError = '';
  }

  async _sendCommand(commandId, payload, signal, timeoutMs = 10000) {
    this.cmdQueue.clear();
    await this._write(
      this.chars.command,
      buildCommand(commandId, payload),
    );
    const raw = await this.cmdQueue.wait(
      (bytes) => {
        const ack = parseCommandAck(bytes);
        return ack !== null && ack.ackId === commandId;
      },
      timeoutMs,
      signal,
    );
    const ack = parseCommandAck(raw);
    if (!ack) {
      throw new Error('命令 ACK 解析失败');
    }
    return ack;
  }

  async start(size, signal) {
    const payload = [
      size & 0xff,
      (size >>> 8) & 0xff,
      (size >>> 16) & 0xff,
      (size >>> 24) & 0xff,
    ];
    const ack = await this._sendCommand(CMD.start, payload, signal);
    if (ack.status !== 0) {
      throw new Error('设备拒绝开始传输（固件大小无效）');
    }
  }

  async stop(signal, timeoutMs = 10000) {
    try {
      await this._sendCommand(CMD.stop, [], signal, timeoutMs);
    } catch (err) {
      // The device may already be verifying/rebooting after the last sector.
      if (signal && signal.aborted) {
        throw err;
      }
    }
  }

  async _sendSectorPackets(sectorIndex, sectorBytes, signal) {
    const t0 = performance.now();
    const packets = buildSectorPackets(sectorIndex, sectorBytes, this.packetSize);
    if (this.useNoRsp) {
      // ATT write commands (no response); the device's sector ACK is the
      // only synchronisation point needed.
      for (const packet of packets) {
        if (signal && signal.aborted) {
          throw abortError();
        }
        await this.chars.recv.writeValueWithoutResponse(packet);
      }
    } else {
      for (const packet of packets) {
        if (signal && signal.aborted) {
          throw abortError();
        }
        await this._write(this.chars.recv, packet);
      }
    }
    this.lastSendMs = Math.round(performance.now() - t0);
    return packets.length;
  }

  async _waitSectorAck(sectorIndex, signal) {
    const t0 = performance.now();
    const raw = await this.fwQueue.wait(
      (bytes) => {
        const ack = parseSectorAck(bytes);
        return ack !== null && ack.sector === sectorIndex;
      },
      30000,
      signal,
    );
    this.lastAckMs = Math.round(performance.now() - t0);
    const ack = parseSectorAck(raw);
    if (!ack) {
      throw new Error('扇区 ACK 解析失败');
    }
    return ack;
  }

  /**
   * Send the whole file. Returns when the device acknowledged every sector
   * and the STOP command was sent (or the device already rebooted).
   */
  async upload(file, { onProgress, onState, onDebug, signal } = {}) {
    const size = file.size;
    const totalSectors = Math.ceil(size / SECTOR_SIZE);
    const report = (sent) => {
      if (typeof onProgress === 'function') {
        onProgress(Math.min(sent, size), size);
      }
    };
    const state = (s) => {
      if (typeof onState === 'function') {
        onState(s);
      }
    };

    await this.start(size, signal);
    state('uploading');
    report(0);

    let index = 0;
    let resyncCount = 0;
    let sectorRetries = 0;
    let sumSendMs = 0;
    let sumAckMs = 0;
    let sendCount = 0;
    const startTime = performance.now();
    while (index < totalSectors) {
      if (signal && signal.aborted) {
        throw abortError();
      }
      const offset = index * SECTOR_SIZE;
      const end = Math.min(size, offset + SECTOR_SIZE);
      const sectorBytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());

      let accepted = false;
      let lastError = null;
      for (let attempt = 0; attempt < 4 && !accepted; attempt++) {
        if (attempt > 0) {
          sectorRetries += 1;
        }
        let ack;
        try {
          this.fwQueue.clear();
          await this._sendSectorPackets(index, sectorBytes, signal);
          ack = await this._waitSectorAck(index, signal);
        } catch (err) {
          if (err && err.name === 'AbortError') {
            throw err;
          }
          if (!this.connected) {
            throw err;
          }
          lastError = err;
          continue;
        }
        if (ack.status === FW_STATUS.ok) {
          sumSendMs += this.lastSendMs || 0;
          sumAckMs += this.lastAckMs || 0;
          sendCount += 1;
          index += 1;
          accepted = true;
        } else if (ack.status === FW_STATUS.sector) {
          resyncCount += 1;
          if (resyncCount > 20) {
            throw new Error('扇区重同步次数过多');
          }
          if (ack.nextSector === index) {
            // Device asks for the same sector again.
          } else if (ack.nextSector > index && ack.nextSector <= totalSectors) {
            index = ack.nextSector;
            accepted = true;
          } else {
            throw new Error(`设备返回了异常的扇区序号 ${ack.nextSector}`);
          }
        } else if (ack.status === FW_STATUS.crc) {
          lastError = new Error(`设备校验第 ${index} 扇区 CRC 失败`);
        } else if (ack.status === FW_STATUS.length) {
          throw new Error('设备报告固件包长度错误');
        } else {
          throw new Error(`未知的扇区 ACK 状态 0x${ack.status.toString(16)}`);
        }
      }
      if (!accepted) {
        throw lastError || new Error(`第 ${index} 扇区重试次数过多`);
      }
      if (typeof onDebug === 'function' && index > 0 && index % 32 === 0) {
        const elapsed = (performance.now() - startTime) / 1000;
        const kb = (index * SECTOR_SIZE / 1024 / elapsed).toFixed(1);
        const avgSend = sendCount ? (sumSendMs / sendCount).toFixed(0) : '0';
        const avgAck = sendCount ? (sumAckMs / sendCount).toFixed(0) : '0';
        onDebug(`已确认 ${index}/${totalSectors} 扇区，重试 ${sectorRetries} 次，平均发送 ${avgSend} ms，平均ACK ${avgAck} ms，${kb} KB/s`);
      }
      report(index * SECTOR_SIZE);
    }

    state('finishing');
    await this.stop(signal);
    report(size);
    state('done');
  }

  disconnect() {
    if (this.device) {
      this.device.removeEventListener('gattserverdisconnected', this._handleDisconnect);
      try {
        if (this.device.gatt && this.device.gatt.connected) {
          this.device.gatt.disconnect();
        }
      } catch (_) {
        // already disconnected
      }
    }
    const err = new Error('已断开连接');
    this.cmdQueue.close(err);
    this.fwQueue.close(err);
    this.device = null;
    this.gatt = null;
    this.chars = null;
  }
}
