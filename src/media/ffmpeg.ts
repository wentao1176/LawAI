import { spawn } from 'node:child_process';
import { access, writeFile } from 'node:fs/promises';
import { join, delimiter, isAbsolute } from 'node:path';
import type { MediaInfo } from '../contracts/entities';
import type { Settings, Shot } from '../contracts/schemas';
import { StudioError } from '../domain/rules';

interface ProcessOutput { stdout: string; stderr: string }
export interface ProcessRunner {
  execute(file: string, args: string[], options: { cwd?: string; signal: AbortSignal; timeoutMs: number }): Promise<ProcessOutput>;
}
export const nodeRunner: ProcessRunner = {
  execute(file, args, options) {
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]);
    return new Promise((resolve, reject) => {
      const env = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'LOCALAPPDATA',
        'APPDATA', 'HOME', 'LANG', 'LC_ALL', 'FONTCONFIG_PATH', 'FONTCONFIG_FILE'].flatMap(name =>
        process.env[name] === undefined ? [] : [[name, process.env[name]]]));
      const child = spawn(file, args, { cwd: options.cwd, windowsHide: true, shell: false, signal, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let startupError: NodeJS.ErrnoException | undefined;
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout = (stdout + chunk).slice(-1024 * 1024); });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-32000); });
      child.on('error', error => { startupError = error; });
      child.on('close', code => {
        if (options.signal.aborted) { reject(options.signal.reason); return; }
        if (signal.aborted) { reject(new StudioError('media_timeout', 'FFmpeg 处理超时，可降低输出分辨率后重试', 504, true)); return; }
        if (startupError?.code === 'ENOENT') {
          reject(new StudioError('ffmpeg_missing', '找不到 FFmpeg 或 ffprobe，请在设置中运行媒体诊断', 422)); return;
        }
        if (code === 0) resolve({ stdout, stderr });
        else reject(new StudioError('media_process', `媒体工具执行失败（退出码 ${code ?? '未知'}）${mediaHint(stderr)}`, 422, true));
      });
    });
  }
};
function mediaHint(message: string) {
  if (/unknown encoder|encoder.*not found/i.test(message)) return '。请使用包含 libx264 与 AAC 的 FFmpeg';
  if (/no such filter.*subtitles|libass/i.test(message)) return '。烧录字幕需要带 libass 的 FFmpeg';
  if (/invalid data|moov atom|error while decoding/i.test(message)) return '。输入媒体容器或视频流已损坏';
  if (/permission|access is denied/i.test(message)) return '。请检查素材目录权限';
  return '';
}
const neverAborted = new AbortController().signal;
const encoders = ['-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p', '-threads', '2'];
const ffArgs = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-filter_threads', '1'];
const videoFormats = ['mov', 'mp4'];
type ProbeStream = { codec_type?: string; codec_name?: string; width?: number; height?: number; duration?: string; pix_fmt?: string; r_frame_rate?: string; disposition?: { attached_pic?: number } };
type ProbeOutput = { streams?: ProbeStream[]; format?: { duration?: string; format_name?: string } };
export interface TimelineCue { startMs: number; endMs: number; text: string }
export interface Timeline {
  schemaVersion: 1; tracks: { kind: 'video' | 'audio' | 'subtitle'; clips: { shotId: string; inMs: number; outMs: number; onTimelineMs: number }[] }[];
  cues: TimelineCue[]; estimated: boolean; notice?: TimelineCue;
}
export function dimensions(aspectRatio: Settings['aspectRatio'], height: number): [number, number] {
  const [wide, high] = aspectRatio.split(':').map(Number);
  const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
  return wide >= high ? [even(height * wide / high), height] : [height, even(height * high / wide)];
}
function subtitleTime(ms: number, separator: string) {
  const part = (value: number) => String(value).padStart(2, '0');
  return `${part(Math.floor(ms / 3600000))}:${part(Math.floor(ms / 60000) % 60)}:${part(Math.floor(ms / 1000) % 60)}${separator}${String(ms % 1000).padStart(3, '0')}`;
}
export function captions(timeline: Timeline, vtt = false, includeNotice = true) {
  const delim = vtt ? '.' : ',';
  const cues = timeline.cues.map(cue => ({ ...cue }));
  if (timeline.notice && includeNotice) {
    if (cues[0]?.startMs === 0) cues[0].text = timeline.notice.text + '\n' + cues[0].text;
    else cues.unshift({ ...timeline.notice, endMs: Math.min(timeline.notice.endMs, cues[0]?.startMs ?? Infinity) });
  }
  const blocks = cues.map((cue, index) =>
    `${index + 1}\n${subtitleTime(cue.startMs, delim)} --> ${subtitleTime(cue.endMs, delim)}\n${cue.text}\n`);
  return (vtt ? 'WEBVTT\n\n' : '') + blocks.join('\n');
}

export class MediaTools {
  constructor(private ffmpeg = process.env.LAWAI_FFMPEG || 'ffmpeg',
    private ffprobe = process.env.LAWAI_FFPROBE || 'ffprobe', private readonly runner = nodeRunner) {}
  configure(paths?: { ffmpeg: string; ffprobe: string }) {
    this.ffmpeg = paths?.ffmpeg ?? (process.env.LAWAI_FFMPEG || 'ffmpeg');
    this.ffprobe = paths?.ffprobe ?? (process.env.LAWAI_FFPROBE || 'ffprobe');
  }

  async doctor() {
    const commands = [[this.ffmpeg, '-version'], [this.ffprobe, '-version']] as const;
    const versions = await Promise.all(commands.map(async ([command, flag]) => {
      try { return (await this.runner.execute(command, [flag], { timeoutMs: 7000, signal: neverAborted })).stdout.split(/\r?\n/)[0]; }
      catch { return undefined; }
    }));
    let h264 = false;
    let subtitles = false;
    let mockOverlay = false;
    let aac = false;
    if (versions[0]) {
      try {
        const [enc, filters] = await Promise.all(['-encoders', '-filters'].map(flag =>
          this.runner.execute(this.ffmpeg, ['-hide_banner', flag], { timeoutMs: 7000, signal: neverAborted })));
        h264 = /\blibx264\b/.test(enc.stdout);
        aac = /\baac\b/.test(enc.stdout);
        subtitles = /\bsubtitles\b/.test(filters.stdout);
        mockOverlay = /\bdrawtext\b/.test(filters.stdout);
      } catch { /* version data still helps diagnose the installation */ }
    }
    return { ffmpeg: versions[0], ffprobe: versions[1], h264, aac, subtitles, mockOverlay,
      available: Boolean(versions[0] && versions[1] && h264) };
  }
  private async inspect(path: string, signal: AbortSignal): Promise<ProbeOutput> {
    const result = await this.runner.execute(this.ffprobe, ['-v', 'error', '-protocol_whitelist', 'file,pipe',
      '-show_streams', '-show_format', '-of', 'json', path], { timeoutMs: 25000, signal });
    return JSON.parse(result.stdout) as ProbeOutput;
  }
  async probe(path: string, signal = neverAborted): Promise<MediaInfo> {
    const result = await this.inspect(path, signal);
    const video = result.streams?.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
    const format = result.format?.format_name ?? '';
    const durationMs = Math.round(Number(video?.duration ?? result.format?.duration) * 1000);
    if (!video?.width || !video.height || video.width > 8192 || video.height > 8192 || !Number.isFinite(durationMs)
        || durationMs < 200 || durationMs > 3_600_000 || !format.split(',').some(item => videoFormats.includes(item))) {
      throw new StudioError('media_invalid', '视频缺少有效流，或容器、分辨率及持续时间不受支持', 422);
    }
    return { durationMs, width: video.width, height: video.height, audio: !!result.streams?.some(stream => stream.codec_type === 'audio'),
      codec: video.codec_name ?? '', format, pixelFormat: video.pix_fmt, fps: video.r_frame_rate };
  }
  async imageInfo(path: string, signal = neverAborted) {
    const video = (await this.inspect(path, signal)).streams?.find(stream => stream.codec_type === 'video');
    if (!video?.width || !video.height || video.width > 8000 || video.height > 8000) {
      throw new StudioError('media_invalid', '图片不可解码或尺寸超过限制', 422);
    }
    return { width: video.width, height: video.height };
  }
  async audioInfo(path: string, signal = neverAborted) {
    const result = await this.inspect(path, signal);
    const audio = result.streams?.find(stream => stream.codec_type === 'audio');
    const durationMs = Math.round(Number(audio?.duration ?? result.format?.duration) * 1000);
    if (!audio?.codec_name || !Number.isFinite(durationMs) || durationMs < 1 || durationMs > 3_600_000) {
      throw new StudioError('media_invalid', '音频缺少可解码流或有效时长', 422);
    }
    return { durationMs, codec: audio.codec_name };
  }
  async providerFrame(input: string, target: string, aspectRatio: Settings['aspectRatio'], signal: AbortSignal) {
    const [width, height] = dimensions(aspectRatio, 720);
    const filter = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,format=rgb24`;
    await this.runner.execute(this.ffmpeg, [...ffArgs, '-protocol_whitelist', 'file,pipe', '-i', input,
      '-vf', filter, '-frames:v', '1', '-threads', '1', '-update', '1', target], { timeoutMs: 30000, signal });
  }
  async fixture(path: string, kind: 'image' | 'video', durationMs: number, signal: AbortSignal) {
    const source = kind === 'image' ? 'smptebars=size=640x640' : 'testsrc2=size=360x640:rate=24';
    const windowsFont = join(process.env.WINDIR ?? 'C:/Windows', 'Fonts', 'arial.ttf').replaceAll('\\', '/').replace(':', '\\:');
    const font = process.platform === 'win32' ? "fontfile='" + windowsFont + "':" : '';
    const watermark = `drawbox=x=0:y=ih/2-40:w=iw:h=80:color=black@0.80:t=fill,drawtext=${font}text=MOCK TEST:fontcolor=white:fontsize=32:x=(w-tw)/2:y=(h-th)/2`;
    await this.runner.execute(this.ffmpeg, [...ffArgs, '-f', 'lavfi', '-i', source, '-vf', watermark,
      ...(kind === 'image' ? ['-frames:v', '1', '-threads', '1', '-update', '1'] : [
        '-t', String(durationMs / 1000), '-an', ...encoders, '-movflags', '+faststart'
      ]), path], { timeoutMs: 60000, signal });
  }
  async compose(workspace: string, clips: { shot: Shot; path: string }[], output: string, settings: Settings,
    mock: boolean, signal: AbortSignal, onStep?: (message: string) => void) {
    if (!clips.length) throw new StudioError('empty_timeline', '没有可合成的有效镜头', 409);
    const sources = await Promise.all(clips.map(clip => this.probe(clip.path, signal)));
    const withAudio = settings.audioMode === 'native_video_audio' && sources.some(source => source.audio);
    const targetShort = Number.parseInt(settings.resolution, 10);
    const shortSide = Math.max(2, Math.floor(Math.min(targetShort, ...sources.map(source => Math.min(source.width, source.height))) / 2) * 2);
    const [width, height] = dimensions(settings.aspectRatio, shortSide);
    const videoFilter = settings.fit === 'crop'
      ? `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`
      : `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`;
    const timeline: Timeline = { schemaVersion: 1, tracks: [{ kind: 'video', clips: [] }], cues: [], estimated: true };
    const names: string[] = [];
    let offset = 0;
    for (const [index, clip] of clips.entries()) {
      signal.throwIfAborted();
      const source = sources[index];
      const normalized = `clip-${index}.mp4`;
      const target = join(workspace, normalized);
      const sample = ['-ar', '48000', '-ac', '2', '-c:a', 'aac', '-b:a', '128k'];
      const audio = !withAudio ? ['-an'] : source.audio
        ? ['-map', '0:a:0', '-af', 'apad', ...sample]
        : ['-map', '1:a:0', ...sample];
      await this.runner.execute(this.ffmpeg, [...ffArgs, '-protocol_whitelist', 'file,pipe', '-i', clip.path,
        ...(withAudio && !source.audio ? ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'] : []),
        '-map', '0:v:0', '-vf', `${videoFilter},setsar=1,fps=${settings.fps}`, ...audio, ...encoders,
        '-t', (source.durationMs / 1000).toFixed(3), target], { timeoutMs: 180000, signal });
      const info = await this.probe(target, signal);
      names.push(normalized);
      timeline.tracks[0].clips.push({ shotId: clip.shot.id, inMs: 0, outMs: info.durationMs, onTimelineMs: offset });
      const lines = clip.shot.subtitles.map(line => line.replace(/[\r\n]+/g, ' ').replace(/-->/g, '→')).filter(Boolean)
        .slice(0, Math.max(1, Math.floor(info.durationMs / 700)));
      lines.forEach((text, n) => timeline.cues.push({
        startMs: offset + Math.floor(info.durationMs * n / lines.length),
        endMs: offset + Math.floor(info.durationMs * (n + 1) / lines.length), text
      }));
      offset += info.durationMs;
      onStep?.(`已规范化 ${index + 1}/${clips.length} 个镜头`);
    }
    const notice = [mock ? '模拟测试' : '', settings.notice].filter(Boolean).join(' · ');
    if (notice) timeline.notice = { startMs: 0, endMs: Math.min(4000, offset), text: notice };
    if (withAudio) timeline.tracks.push({ kind: 'audio', clips: timeline.tracks[0].clips });
    timeline.tracks.push({ kind: 'subtitle', clips: timeline.tracks[0].clips });
    const subtitlePath = join(workspace, 'subtitles.srt');
    await writeFile(subtitlePath, captions(timeline), 'utf8');
    await writeFile(join(workspace, 'concat.txt'), names.map(name => `file '${name}'`).join('\n'), 'utf8');
    const filters: string[] = [];
    if (settings.burnSubtitles && (timeline.cues.length || timeline.notice)) {
      const font = process.platform === 'win32' ? 'Microsoft YaHei' : 'Noto Sans CJK SC';
      if (timeline.cues.length) {
        await writeFile(join(workspace, 'dialogue.srt'), captions(timeline, false, false), 'utf8');
        filters.push(`subtitles=dialogue.srt:force_style='FontName=${font},FontSize=14,Outline=2,MarginV=25'`);
      }
      if (timeline.notice) {
        await writeFile(join(workspace, 'notice.srt'), captions({ ...timeline, cues: [timeline.notice], notice: undefined }), 'utf8');
        filters.push(`subtitles=notice.srt:force_style='FontName=${font},FontSize=10,Outline=1,Alignment=8,MarginV=16'`);
      }
    }
    await this.runner.execute(this.ffmpeg, [...ffArgs, '-f', 'concat', '-safe', '1', '-i', 'concat.txt',
      ...(filters.length ? ['-vf', filters.join(','), ...encoders, '-c:a', 'copy'] : ['-c', 'copy']),
      '-movflags', '+faststart', output], { cwd: workspace, timeoutMs: 600000, signal });
    const info = await this.probe(output, signal);
    if (Math.abs(info.durationMs - offset) > Math.max(200, clips.length * 50) || info.codec !== 'h264' || info.audio !== withAudio) {
      throw new StudioError('composition_check', '成片时长、编码或音轨与时间轴不一致', 422);
    }
    return { info, timeline, subtitlePath, actualAudioMode: withAudio ? 'native_video_audio' : 'silent_subtitles' };
  }
}

export async function checkMediaDirectory(path: string) {
  if (!isAbsolute(path)) throw new StudioError('media_path', 'FFmpeg 目录应为绝对路径');
  const exe = process.platform === 'win32' ? '.exe' : '';
  const paths = { ffmpeg: join(path, 'ffmpeg' + exe), ffprobe: join(path, 'ffprobe' + exe) };
  try { await Promise.all(Object.values(paths).map(value => access(value))); }
  catch { throw new StudioError('media_path', '所选目录必须同时包含 FFmpeg 和 ffprobe 可执行文件'); }
  return paths;
}
export function extraPaths(directory?: string) { return [directory, process.env.PATH].filter(Boolean).join(delimiter); }
