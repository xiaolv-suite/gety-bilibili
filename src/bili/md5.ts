/** 纯 TS MD5（WBI 签名用）：无第三方依赖，仅处理 UTF-8 字符串。 */

function toUtf8Bytes(input: string): Uint8Array {
	return new TextEncoder().encode(input);
}

function rotl(x: number, n: number): number {
	return ((x << n) | (x >>> (32 - n))) >>> 0;
}

function add32(a: number, b: number): number {
	return (a + b) >>> 0;
}

const S = [
	7,
	12,
	17,
	22,
	7,
	12,
	17,
	22,
	7,
	12,
	17,
	22,
	7,
	12,
	17,
	22,
	5,
	9,
	14,
	20,
	5,
	9,
	14,
	20,
	5,
	9,
	14,
	20,
	5,
	9,
	14,
	20,
	4,
	11,
	16,
	23,
	4,
	11,
	16,
	23,
	4,
	11,
	16,
	23,
	4,
	11,
	16,
	23,
	6,
	10,
	15,
	21,
	6,
	10,
	15,
	21,
	6,
	10,
	15,
	21,
	6,
	10,
	15,
	21,
];

const K = new Uint32Array(64);
for (let i = 0; i < 64; i++) {
	K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0;
}

/** MD5 摘要（小写 hex）。 */
export function md5Hex(input: string): string {
	const bytes = toUtf8Bytes(input);
	const origLen = bytes.length;
	const bitLen = origLen * 8;
	// padding: 0x80 + zeros + 8 字节 little-endian bit length
	const padded = ((origLen + 8) >> 6) * 64 + 64;
	const buf = new Uint8Array(padded);
	buf.set(bytes);
	buf[origLen] = 0x80;
	const dv = new DataView(buf.buffer);
	dv.setUint32(padded - 8, bitLen >>> 0, true);
	dv.setUint32(padded - 4, Math.floor(bitLen / 2 ** 32), true);

	let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
	const m = new Uint32Array(16);
	for (let off = 0; off < padded; off += 64) {
		for (let i = 0; i < 16; i++) m[i] = dv.getUint32(off + i * 4, true);
		let a = a0, b = b0, c = c0, d = d0;
		for (let i = 0; i < 64; i++) {
			let f: number, g: number;
			if (i < 16) {
				f = (b & c) | (~b & d);
				g = i;
			} else if (i < 32) {
				f = (d & b) | (~d & c);
				g = (5 * i + 1) % 16;
			} else if (i < 48) {
				f = b ^ c ^ d;
				g = (3 * i + 5) % 16;
			} else {
				f = c ^ (b | ~d);
				g = (7 * i) % 16;
			}
			f = add32(add32(f, a), add32(K[i], m[g]));
			a = d;
			d = c;
			c = b;
			b = add32(b, rotl(f, S[i]));
		}
		a0 = add32(a0, a);
		b0 = add32(b0, b);
		c0 = add32(c0, c);
		d0 = add32(d0, d);
	}
	const out = new Uint8Array(16);
	const odv = new DataView(out.buffer);
	odv.setUint32(0, a0, true);
	odv.setUint32(4, b0, true);
	odv.setUint32(8, c0, true);
	odv.setUint32(12, d0, true);
	return [...out].map((b) => b.toString(16).padStart(2, '0')).join('');
}
