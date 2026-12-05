// Small dependency-free QR code encoder (byte mode, error-correction level L,
// versions 1–10) used by the admin "Tables & QR links" screen.
// Returns an SVG string so the browser can render the code without any network.

const EC_LEVEL_BITS = 1; // L → 01

// version: { ecCodewordsPerBlock, blocks: [[blockCount, dataCodewordsPerBlock], ...] }
const RS_BLOCKS = {
  1: { ec: 7, blocks: [[1, 19]] },
  2: { ec: 10, blocks: [[1, 34]] },
  3: { ec: 15, blocks: [[1, 55]] },
  4: { ec: 20, blocks: [[1, 80]] },
  5: { ec: 26, blocks: [[1, 108]] },
  6: { ec: 18, blocks: [[2, 68]] },
  7: { ec: 20, blocks: [[2, 78]] },
  8: { ec: 24, blocks: [[2, 97]] },
  9: { ec: 30, blocks: [[2, 116]] },
  10: { ec: 18, blocks: [[2, 68], [2, 69]] },
};

const ALIGNMENT = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

// --- GF(256) arithmetic ----------------------------------------------------
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let value = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = value;
    LOG[value] = i;
    value <<= 1;
    if (value & 0x100) value ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255];
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return EXP[LOG[a] + LOG[b]];
}

function generatorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, degree) {
  const generator = generatorPoly(degree);
  const remainder = new Array(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ remainder[0];
    remainder.shift();
    remainder.push(0);
    for (let i = 0; i < degree; i += 1) remainder[i] ^= gfMul(generator[i + 1], factor);
  }
  return remainder;
}

// --- Bit stream ------------------------------------------------------------
function dataCodewords(version) {
  return RS_BLOCKS[version].blocks.reduce((sum, [count, words]) => sum + count * words, 0);
}

function encodeBytes(bytes) {
  let version = 0;
  for (let candidate = 1; candidate <= 10; candidate += 1) {
    const lengthBits = candidate < 10 ? 8 : 16;
    if (4 + lengthBits + bytes.length * 8 <= dataCodewords(candidate) * 8) {
      version = candidate;
      break;
    }
  }
  if (!version) throw new Error('Text is too long for a QR code.');

  const capacity = dataCodewords(version);
  const lengthBits = version < 10 ? 8 : 16;
  const bits = [];

  const put = (value, length) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };

  put(0b0100, 4);
  put(bytes.length, lengthBits);
  for (const byte of bytes) put(byte, 8);

  const totalBits = capacity * 8;
  for (let i = 0; i < 4 && bits.length < totalBits; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j];
    codewords.push(byte);
  }

  let padIndex = 0;
  while (codewords.length < capacity) {
    codewords.push(padIndex % 2 === 0 ? 0xec : 0x11);
    padIndex += 1;
  }

  return { version, codewords };
}

function interleave(codewords, version) {
  const { ec, blocks } = RS_BLOCKS[version];
  const dataBlocks = [];
  let offset = 0;

  for (const [count, words] of blocks) {
    for (let block = 0; block < count; block += 1) {
      dataBlocks.push(codewords.slice(offset, offset + words));
      offset += words;
    }
  }

  const ecBlocks = dataBlocks.map((block) => rsRemainder(block, ec));
  const result = [];
  const widest = Math.max(...dataBlocks.map((block) => block.length));

  for (let i = 0; i < widest; i += 1) {
    for (const block of dataBlocks) if (i < block.length) result.push(block[i]);
  }
  for (let i = 0; i < ec; i += 1) {
    for (const block of ecBlocks) result.push(block[i]);
  }

  return result;
}

// --- Matrix ----------------------------------------------------------------
function formatBits(mask) {
  const data = (EC_LEVEL_BITS << 3) | mask;
  let remainder = data;
  for (let i = 0; i < 10; i += 1) remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
  return ((data << 10) | remainder) ^ 0x5412;
}

function versionBits(version) {
  let remainder = version;
  for (let i = 0; i < 12; i += 1) remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
  return (version << 12) | remainder;
}

function baseMatrix(version) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array(size).fill(0));
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));

  const set = (x, y, dark) => {
    modules[y][x] = dark ? 1 : 0;
    reserved[y][x] = true;
  };

  // Finder patterns + separators.
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const distance = Math.max(Math.abs(dx), Math.abs(dy));
        set(x, y, distance !== 2 && distance !== 4);
      }
    }
  }

  // Timing patterns.
  for (let i = 8; i < size - 8; i += 1) {
    set(i, 6, i % 2 === 0);
    set(6, i, i % 2 === 0);
  }

  // Alignment patterns (skipping the three finder corners).
  const positions = ALIGNMENT[version] ?? [];
  const far = size - 7;
  for (const cx of positions) {
    for (const cy of positions) {
      const nearFinder =
        (cx === 6 && cy === 6) || (cx === 6 && cy === far) || (cx === far && cy === 6);
      if (nearFinder) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }

  // Reserve the format information areas (filled in once the mask is known).
  for (let i = 0; i < 9; i += 1) {
    reserved[8][i] = true;
    reserved[i][8] = true;
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8][size - 1 - i] = true;
    reserved[size - 1 - i][8] = true;
  }

  // Version information for versions 7 and up.
  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const bit = (bits >>> i) & 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      modules[b][a] = bit;
      reserved[b][a] = true;
      modules[a][b] = bit;
      reserved[a][b] = true;
    }
  }

  return { size, modules, reserved };
}

function drawCodewords(modules, reserved, size, data) {
  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vertical = 0; vertical < size; vertical += 1) {
      for (let column = 0; column < 2; column += 1) {
        const x = right - column;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vertical : vertical;
        if (!reserved[y][x] && bitIndex < data.length * 8) {
          modules[y][x] = (data[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1;
          bitIndex += 1;
        }
      }
    }
  }
}

function drawFormat(modules, reserved, size, mask) {
  const bits = formatBits(mask);
  const bit = (index) => (bits >>> index) & 1;

  for (let i = 0; i <= 5; i += 1) {
    modules[i][8] = bit(i);
    reserved[i][8] = true;
  }
  modules[7][8] = bit(6);
  modules[8][8] = bit(7);
  modules[8][7] = bit(8);
  for (let i = 9; i < 15; i += 1) {
    modules[8][14 - i] = bit(i);
    reserved[8][14 - i] = true;
  }
  for (let i = 0; i < 6; i += 1) reserved[i][8] = true;
  reserved[7][8] = true;
  reserved[8][8] = true;
  reserved[8][7] = true;

  for (let i = 0; i < 8; i += 1) {
    modules[8][size - 1 - i] = bit(i);
    reserved[8][size - 1 - i] = true;
  }
  for (let i = 8; i < 15; i += 1) {
    modules[size - 15 + i][8] = bit(i);
    reserved[size - 15 + i][8] = true;
  }
  modules[size - 8][8] = 1; // Always-dark module.
  reserved[size - 8][8] = true;
}

function maskMatches(mask, x, y) {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (x + y) % 3 === 0;
    case 4:
      return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

function applyMask(modules, reserved, size, mask) {
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (reserved[y][x]) continue;
      if (maskMatches(mask, x, y)) modules[y][x] ^= 1;
    }
  }
}

function penaltyScore(modules, size) {
  const finderA = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const finderB = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  let score = 0;

  const scanLine = (get) => {
    let runColor = get(0);
    let run = 1;
    for (let i = 1; i < size; i += 1) {
      if (get(i) === runColor) {
        run += 1;
      } else {
        if (run >= 5) score += run - 2;
        runColor = get(i);
        run = 1;
      }
    }
    if (run >= 5) score += run - 2;

    for (let i = 0; i + 10 < size; i += 1) {
      let matchesA = true;
      let matchesB = true;
      for (let j = 0; j < 11; j += 1) {
        const value = get(i + j);
        if (value !== finderA[j]) matchesA = false;
        if (value !== finderB[j]) matchesB = false;
      }
      if (matchesA || matchesB) score += 40;
    }
  };

  for (let y = 0; y < size; y += 1) scanLine((x) => modules[y][x]);
  for (let x = 0; x < size; x += 1) scanLine((y) => modules[y][x]);

  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const value = modules[y][x];
      if (
        value === modules[y][x + 1] &&
        value === modules[y + 1][x] &&
        value === modules[y + 1][x + 1]
      ) {
        score += 3;
      }
    }
  }

  let dark = 0;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) dark += modules[y][x];
  }
  const ratio = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(ratio - 50) / 5) * 10;

  return score;
}

export function qrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  const { version, codewords } = encodeBytes(bytes);
  const data = interleave(codewords, version);
  const size = version * 4 + 17;

  let best = null;
  for (let mask = 0; mask < 8; mask += 1) {
    const { modules, reserved } = baseMatrix(version);
    drawCodewords(modules, reserved, size, data);
    applyMask(modules, reserved, size, mask);
    drawFormat(modules, reserved, size, mask);

    const score = penaltyScore(modules, size);
    if (!best || score < best.score) best = { modules, score };
  }

  return best.modules;
}

export function qrSvg(text, { size = 132, margin = 4, dark = '#231b15', light = '#ffffff' } = {}) {
  const modules = qrMatrix(text);
  const count = modules.length;
  const box = count + margin * 2;

  let path = '';
  for (let y = 0; y < count; y += 1) {
    for (let x = 0; x < count; x += 1) {
      if (modules[y][x]) path += `M${x + margin} ${y + margin}h1v1h-1z`;
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${box} ${box}" width="${size}" height="${size}" ` +
    `role="img" aria-label="QR code" shape-rendering="crispEdges">` +
    `<rect width="${box}" height="${box}" fill="${light}"/>` +
    `<path d="${path}" fill="${dark}"/></svg>`
  );
}
