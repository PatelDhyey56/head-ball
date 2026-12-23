import type { UdpWirePacket } from './protocol.js';

const MAGIC_0 = 0x48; // 'H'
const MAGIC_1 = 0x42; // 'B'
const PROTOCOL_VERSION = 1;
const HEADER_BYTES = 4;

const enum PacketTag {
  HELLO = 1,
  HELLO_ACK = 2,
  INPUT = 3,
  ACTION = 4,
  PING = 5,
  PONG = 6,
  SNAPSHOT = 7,
  EVENT = 8,
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function tagForType(type: UdpWirePacket['type']): PacketTag {
  switch (type) {
    case 'HELLO':
      return PacketTag.HELLO;
    case 'HELLO_ACK':
      return PacketTag.HELLO_ACK;
    case 'INPUT':
      return PacketTag.INPUT;
    case 'ACTION':
      return PacketTag.ACTION;
    case 'PING':
      return PacketTag.PING;
    case 'PONG':
      return PacketTag.PONG;
    case 'SNAPSHOT':
      return PacketTag.SNAPSHOT;
    case 'EVENT':
      return PacketTag.EVENT;
  }
}

/**
 * Encodes a UDP gameplay datagram with a 4-byte framing header:
 * [0x48 'H', 0x42 'B', version=1, tag] followed by UTF-8 JSON body.
 */
export function encodeUdpPacket(packet: UdpWirePacket): Uint8Array {
  const jsonBytes = textEncoder.encode(JSON.stringify(packet));
  const out = new Uint8Array(HEADER_BYTES + jsonBytes.length);
  out[0] = MAGIC_0;
  out[1] = MAGIC_1;
  out[2] = PROTOCOL_VERSION;
  out[3] = tagForType(packet.type);
  out.set(jsonBytes, HEADER_BYTES);
  return out;
}

/**
 * Decodes and validates incoming binary UDP datagrams from either Node dgram
 * sockets or browser WebRTC unreliable DataChannels.
 */
export function decodeUdpPacket(raw: Uint8Array | ArrayBuffer): UdpWirePacket | null {
  const view = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (view.byteLength <= HEADER_BYTES) {
    return null;
  }
  if (view[0] !== MAGIC_0 || view[1] !== MAGIC_1 || view[2] !== PROTOCOL_VERSION) {
    return null;
  }
  const tag = view[3];
  if (tag < PacketTag.HELLO || tag > PacketTag.EVENT) {
    return null;
  }

  try {
    const jsonText = textDecoder.decode(view.subarray(HEADER_BYTES));
    const parsed = JSON.parse(jsonText) as Partial<UdpWirePacket>;
    if (!parsed || typeof parsed.type !== 'string') {
      return null;
    }
    return parsed as UdpWirePacket;
  } catch {
    return null;
  }
}
