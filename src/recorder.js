'use strict';

const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const net = require('net');
const path = require('path');
const fs = require('fs');

const LEVELS = ['speed', 'balanced', 'quality', 'max'];

// Presets tuned to keep up with real-time capture
const PRESETS = {
  x264: ['ultrafast', 'superfast', 'veryfast', 'faster'],
  nvenc: ['p1', 'p3', 'p5', 'p6'],
  qsv: ['veryfast', 'faster', 'medium', 'slow'],
  amf: ['speed', 'balanced', 'quality', 'quality']
};

const ENCODER_NAMES = {
  x264: 'CPU (x264)',
  nvenc: 'NVIDIA NVENC',
  qsv: 'Intel Quick Sync',
  amf: 'AMD AMF'
};

const START_WINDOW_MS = 2000;

// Opens inputs after reading as little as possible
const FAST_PROBE = ['-probesize', '32', '-analyzeduration', '0', '-fpsprobesize', '0'];

// Encoder arguments for the chosen encoder, quality preset and rate control
function videoCodecArgs(s) {
  const lvl = Math.max(0, LEVELS.indexOf(s.preset));
  const kb = Math.max(500, Math.round(s.bitrate));
  const cq = String(Math.min(51, Math.max(0, Math.round(s.cq))));
  const cbr = s.rateControl !== 'quality';
  const vbv = ['-b:v', `${kb}k`, '-maxrate', `${kb}k`, '-bufsize', `${kb * 2}k`];

  switch (s.encoder) {
    case 'nvenc':
      return ['-c:v', 'h264_nvenc', '-preset', PRESETS.nvenc[lvl],
        ...(cbr ? ['-rc', 'cbr', ...vbv] : ['-rc', 'vbr', '-cq', cq, '-b:v', '0']),
        '-pix_fmt', 'yuv420p'];
    case 'qsv':
      return ['-c:v', 'h264_qsv', '-preset', PRESETS.qsv[lvl],
        ...(cbr ? vbv : ['-global_quality', cq]),
        '-pix_fmt', 'nv12'];
    case 'amf':
      return ['-c:v', 'h264_amf', '-quality', PRESETS.amf[lvl],
        ...(cbr ? ['-rc', 'cbr', ...vbv] : ['-rc', 'cqp', '-qp_i', cq, '-qp_p', cq]),
        '-pix_fmt', 'nv12'];
    default:
      return ['-c:v', 'libx264', '-preset', PRESETS.x264[lvl],
        ...(cbr ? vbv : ['-crf', cq]),
        '-pix_fmt', 'yuv420p'];
  }
}

function tail(text, lines = 6) {
  return String(text || '').trim().split(/\r?\n/).slice(-lines).join('\n');
}

// Reads frame, dup and drop counts from an FFmpeg stats line
function parseStats(line) {
  const num = key => {
    const m = line.match(new RegExp(`${key}=\\s*([\\d.]+)`));
    return m ? Number(m[1]) : 0;
  };
  return { frames: num('frame'), dup: num('dup'), drop: num('drop'), speed: num('speed') };
}

function captureLabel(c) {
  return c.method === 'dda' ? `Desktop Duplication (output ${c.output})` : 'GDI';
}

class Recorder extends EventEmitter {
  constructor(opts) {
    super();
    this.ffmpeg = opts.ffmpeg;
    this.region = opts.region;
    this.s = opts.settings;
    this.hasAudio = !!opts.hasAudio;
    this.audioInfo = opts.audioInfo || '';
    this.audioBytes = 0;
    this.segAudio = { sent: 0, early: 0, connectedAt: 0, spawnedAt: 0 };
    this.outFile = opts.outFile;
    this.logFile = opts.logFile || null;
    this.resolveCapture = opts.resolveCapture || (async () => ({ method: 'gdi' }));
    this.encoder = opts.encoder || 'x264';
    this.encoderAuto = !!opts.encoderAuto;
    this.tmpDir = path.join(path.dirname(this.outFile), '.' + path.basename(this.outFile, '.mp4') + '.parts');

    // Output size stays fixed so segments can be joined without re-encoding
    const even = v => Math.max(2, Math.floor(v / 2) * 2);
    this.outW = even(this.region.width * this.s.scale);
    this.outH = even(this.region.height * this.s.scale);

    this.chain = Promise.resolve();
    this.state = 'idle';
    this.segments = [];
    this.doneBytes = 0;
    this.segIndex = 0;
    this.attemptIndex = 0;
    this.proc = null;
    this.procExit = null;
    this.currentFile = null;
    this.active = false;
    this.starting = false;
    this.server = null;
    this.sock = null;
    this.log = '';
    this.lastStats = null;
    this.encoderLocked = false;
    this.forceGdi = false;
    this.captureUsed = new Set();
    this.totals = { frames: 0, dup: 0, drop: 0 };
  }

  async start() {
    fs.mkdirSync(this.tmpDir, { recursive: true });
    this.writeLog([
      `Screen Fish recording ${new Date().toISOString()}`,
      `Output: ${this.outFile}`,
      `Region: ${this.region.x},${this.region.y} ${this.region.width}x${this.region.height} (${this.region.kind || 'region'})`,
      `Audio: ${this.audioInfo || (this.hasAudio ? 'on' : 'off')}`,
      `Settings: ${this.s.fps} fps, ${this.s.encoder} -> ${this.encoder}, preset ${this.s.preset}, ${this.s.rateControl === 'quality' ? `CQ ${this.s.cq}` : `${this.s.bitrate} kbps`}, scale ${this.s.scale}, capture ${this.s.captureMethod}, audio ${this.hasAudio ? 'on' : 'off'}`
    ].join('\n'), true);
    await this.startSegment();
    this.state = 'recording';
  }

  // Runs operations one at a time
  run(fn) {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => {});
    return p;
  }

  pause() {
    return this.run(async () => {
      if (this.state !== 'recording') return;
      this.state = 'pausing';
      await this.stopSegment();
      this.state = 'paused';
    });
  }

  resume() {
    return this.run(async () => {
      if (this.state !== 'paused') return;
      await this.startSegment();
      this.state = 'recording';
    });
  }

  // Moves the capture area, starting a new segment when recording
  relocate(region) {
    return this.run(async () => {
      if (this.state === 'stopped') return;
      this.region = region;
      if (this.state !== 'recording') return;
      await this.stopSegment();
      try {
        await this.startSegment();
      } catch (err) {
        this.state = 'paused';
        this.emit('failed', err.message);
      }
    });
  }

  stop() {
    return this.run(async () => {
      if (this.state === 'stopped') throw new Error('Already stopped.');
      if (this.state === 'recording' || this.proc) await this.stopSegment();
      this.state = 'stopped';

      if (!this.segments.length) {
        this.cleanup();
        throw new Error('Nothing was recorded.');
      }

      await this.concat();
      this.cleanup();
      this.writeLog(`Finished. Frames ${this.totals.frames}, repeated ${this.totals.dup}, dropped ${this.totals.drop}`);
      return this.outFile;
    });
  }

  // Summary of how well capture kept up
  report() {
    const t = this.totals;
    const ratio = t.frames ? t.dup / t.frames : 0;
    return {
      frames: t.frames,
      dup: t.dup,
      drop: t.drop,
      dupRatio: ratio,
      effectiveFps: Math.round(this.s.fps * (1 - ratio)),
      targetFps: this.s.fps,
      hasAudio: this.hasAudio,
      audioBytes: this.audioBytes,
      encoder: this.encoder,
      encoderName: ENCODER_NAMES[this.encoder] || this.encoder,
      capture: Array.from(this.captureUsed)
    };
  }

  size() {
    let bytes = this.doneBytes;
    if (this.currentFile) {
      try { bytes += fs.statSync(this.currentFile).size; } catch (e) { /* not created yet */ }
    }
    return bytes;
  }

  writeAudio(buf) {
    if (this.active && this.sock && !this.sock.destroyed && this.sock.writable) {
      this.sock.write(buf);
      this.segAudio.sent += buf.length;
      this.audioBytes += buf.length;
    } else if (this.active) {
      this.segAudio.early += buf.length;
    }
  }

  writeLog(text, reset) {
    if (!this.logFile) return;
    try {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
      if (reset) fs.writeFileSync(this.logFile, text + '\n');
      else fs.appendFileSync(this.logFile, text + '\n');
    } catch (e) {
      // Logging is best-effort
    }
  }

  openPipe(name) {
    return new Promise((resolve, reject) => {
      const server = net.createServer(sock => {
        if (this.sock) { sock.destroy(); return; }
        sock.on('error', err => { this.log = (this.log + `\naudio pipe: ${err.message}`).slice(-6000); });
        this.sock = sock;
        this.segAudio.connectedAt = Date.now();
      });
      server.once('error', reject);
      server.listen(name, () => resolve());
      this.server = server;
    });
  }

  closePipe() {
    if (this.sock) {
      try { this.sock.end(); } catch (e) { /* ignore */ }
      this.sock = null;
    }
    if (this.server) {
      try { this.server.close(); } catch (e) { /* ignore */ }
      this.server = null;
    }
  }

  // Video input is opened before audio so both timelines start together
  buildArgs(file, pipeName, capture, encoder) {
    const s = this.s;
    const r = this.region;
    const fps = String(s.fps);
    const mouse = s.cursor ? '1' : '0';
    const args = ['-hide_banner', '-loglevel', 'error', '-stats', '-stats_period', '1', '-y'];

    if (capture.method === 'dda') {
      const src = [
        `ddagrab=output_idx=${capture.output}`,
        `framerate=${fps}`,
        `draw_mouse=${mouse}`,
        `video_size=${r.width}x${r.height}`,
        `offset_x=${capture.offsetX}`,
        `offset_y=${capture.offsetY}`
      ].join(':');
      args.push('-thread_queue_size', '64', ...FAST_PROBE, '-f', 'lavfi', '-i', `${src},hwdownload,format=bgra`);
    } else {
      args.push(
        '-thread_queue_size', '64',
        ...FAST_PROBE,
        '-f', 'gdigrab',
        '-framerate', fps,
        '-draw_mouse', mouse,
        '-offset_x', String(r.x),
        '-offset_y', String(r.y),
        '-video_size', `${r.width}x${r.height}`,
        '-i', 'desktop'
      );
    }

    if (pipeName) {
      args.push('-thread_queue_size', '4096', ...FAST_PROBE, '-f', 'f32le', '-ar', '48000', '-ac', '2');
      if (s.audioDelay) args.push('-itsoffset', (s.audioDelay / 1000).toFixed(3));
      args.push('-i', pipeName);
    }

    args.push('-map', '0:v');
    if (pipeName) args.push('-map', '1:a');

    if (r.width !== this.outW || r.height !== this.outH) {
      const w = this.outW;
      const h = this.outH;
      args.push('-vf', `scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`);
    }

    args.push(...videoCodecArgs(Object.assign({}, s, { encoder })), '-g', String(s.fps * 2), '-fps_mode', 'cfr', '-r', fps);

    if (pipeName) args.push('-c:a', 'aac', '-b:a', `${s.audioBitrate}k`, '-ar', '48000');

    args.push(file);
    return args;
  }

  // Starts a segment, falling back to GDI capture or CPU encoding when needed
  async startSegment() {
    const idx = this.segIndex++;
    const file = path.join(this.tmpDir, `part-${String(idx).padStart(3, '0')}.mkv`);

    let capture = { method: 'gdi', reason: 'fallback' };
    if (!this.forceGdi) {
      try {
        capture = await this.resolveCapture(this.region);
      } catch (e) {
        capture = { method: 'gdi', reason: 'lookup failed' };
      }
    }
    if (capture.error) throw new Error(capture.error);

    const gdi = { method: 'gdi', reason: 'fallback' };
    const attempts = [{ capture, encoder: this.encoder }];
    const canFallbackCapture = capture.method === 'dda' && this.s.captureMethod === 'auto';
    const canFallbackEncoder = !this.encoderLocked && this.encoderAuto && this.encoder !== 'x264';

    if (canFallbackCapture) attempts.push({ capture: gdi, encoder: this.encoder });
    if (canFallbackEncoder) {
      attempts.push({ capture, encoder: 'x264' });
      if (canFallbackCapture) attempts.push({ capture: gdi, encoder: 'x264' });
    }

    let lastErr = null;
    for (const a of attempts) {
      try {
        await this.spawnSegment(file, a.capture, a.encoder);
        if (a.capture.method === 'gdi' && capture.method === 'dda') {
          this.forceGdi = true;
          this.emit('notice', 'Desktop Duplication isn\u2019t available here, so GDI capture is being used. Frame rate may be lower.');
        }
        if (a.encoder !== this.encoder) {
          this.emit('notice', `${ENCODER_NAMES[this.encoder] || this.encoder} couldn\u2019t start, so CPU (x264) encoding is being used.`);
        }
        this.encoder = a.encoder;
        this.encoderLocked = true;
        this.captureUsed.add(a.capture.method === 'dda' ? 'Desktop Duplication' : 'GDI');
        return;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('FFmpeg failed to start.');
  }

  async spawnSegment(file, capture, encoder) {
    const attempt = this.attemptIndex++;
    let pipeName = null;

    this.sock = null;
    this.log = '';
    this.lastStats = null;
    this.segAudio = { sent: 0, early: 0, connectedAt: 0, spawnedAt: 0 };

    try { fs.rmSync(file, { force: true }); } catch (e) { /* ignore */ }

    if (this.hasAudio) {
      pipeName = `\\\\.\\pipe\\screen-fish-${process.pid}-${Date.now()}-${attempt}`;
      await this.openPipe(pipeName);
    }

    const args = this.buildArgs(file, pipeName, capture, encoder);
    this.writeLog(`\n[segment ${path.basename(file)}] capture: ${captureLabel(capture)}${capture.reason ? ` (${capture.reason})` : ''}, encoder: ${encoder}\nffmpeg ${args.map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`);

    const proc = spawn(this.ffmpeg, args, {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe']
    });

    this.proc = proc;
    this.currentFile = file;
    this.active = true;
    this.segAudio.spawnedAt = Date.now();

    this.procExit = new Promise(resolve => {
      proc.on('error', err => {
        this.log += '\n' + err.message;
        resolve(-1);
      });
      proc.on('close', code => resolve(code));
    });

    proc.stdin.on('error', () => {});

    let partial = '';
    proc.stderr.on('data', d => {
      partial += d;
      const lines = partial.split(/[\r\n]+/);
      partial = lines.pop();
      lines.forEach(line => this.onStderr(line));
    });

    const exit = this.procExit.then(code => {
      if (partial) this.onStderr(partial);
      return code;
    });

    exit.then(() => {
      if (this.proc === proc) this.proc = null;
      if (this.active && this.currentFile === file && !this.starting) {
        this.active = false;
        this.writeLog(`FFmpeg stopped unexpectedly:\n${tail(this.log, 20)}`);
        this.emit('failed', tail(this.log) || 'FFmpeg stopped unexpectedly.');
      }
    });

    // Fails fast when FFmpeg rejects the capture source or encoder
    this.starting = true;
    const early = await Promise.race([
      exit.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), START_WINDOW_MS))
    ]);
    this.starting = false;

    if (early) {
      this.active = false;
      this.closePipe();
      this.currentFile = null;
      this.writeLog(`Failed to start:\n${tail(this.log, 20)}`);
      throw new Error(tail(this.log) || 'FFmpeg failed to start.');
    }
  }

  onStderr(line) {
    const text = line.trim();
    if (!text) return;
    if (/^frame=/.test(text)) {
      this.lastStats = text;
    } else {
      this.log = (this.log + '\n' + text).slice(-6000);
    }
  }

  async stopSegment() {
    const proc = this.proc;
    const file = this.currentFile;
    this.active = false;

    if (proc) {
      try { proc.stdin.write('q'); } catch (e) { /* ignore */ }
      this.closePipe();
      const timer = setTimeout(() => { try { proc.kill(); } catch (e) { /* ignore */ } }, 10000);
      await this.procExit;
      clearTimeout(timer);
    } else {
      this.closePipe();
    }

    this.proc = null;
    this.currentFile = null;

    if (this.lastStats) {
      const st = parseStats(this.lastStats);
      this.totals.frames += st.frames;
      this.totals.dup += st.dup;
      this.totals.drop += st.drop;
      this.writeLog(`Stats: ${this.lastStats}`);
    }
    if (this.hasAudio) {
      const a = this.segAudio;
      const kb = n => `${Math.round(n / 1024)} KB`;
      this.writeLog(`Audio pipe: ${a.connectedAt ? `connected ${a.connectedAt - a.spawnedAt} ms after FFmpeg started` : 'FFmpeg never connected'}, ${kb(a.sent)} sent, ${kb(a.early)} arrived before it connected`);
    }
    if (this.log.trim()) this.writeLog(`Messages:\n${tail(this.log, 20)}`);

    if (file) {
      try {
        const size = fs.statSync(file).size;
        if (size > 2048) {
          this.segments.push(file);
          this.doneBytes += size;
        }
      } catch (e) { /* segment not written */ }
    }
  }

  concat() {
    const list = path.join(this.tmpDir, 'list.txt');
    const lines = this.segments.map(f => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
    fs.writeFileSync(list, lines.join('\n'));

    const args = ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'concat', '-safe', '0', '-i', list,
      '-map', '0', '-c', 'copy', '-movflags', '+faststart', this.outFile];

    return new Promise((resolve, reject) => {
      let log = '';
      const proc = spawn(this.ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      proc.stderr.on('data', d => { log = (log + d).slice(-4000); });
      proc.on('error', err => reject(err));
      proc.on('exit', code => {
        if (code === 0) resolve();
        else {
          this.writeLog(`Join failed:\n${tail(log, 20)}`);
          reject(new Error(`Could not finalise the MP4. Parts kept in ${this.tmpDir}\n${tail(log)}`));
        }
      });
    });
  }

  cleanup() {
    try { fs.rmSync(this.tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

Recorder.videoCodecArgs = videoCodecArgs;
Recorder.ENCODER_NAMES = ENCODER_NAMES;
module.exports = Recorder;
