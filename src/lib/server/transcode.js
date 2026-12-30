// Converting a film while it plays, for "Watch" in a browser that can't play the file
// itself. The encode runs on the Intel iGPU (h264_vaapi) so it keeps up with playback.
import { spawn } from 'node:child_process';
import { VAAPI_DEVICE } from './media.js';

const vf = (maxH) => `scale=-2:'min(${maxH},ih)',format=nv12,hwupload`;

/** On-the-fly transcode to a fragmented MP4 stream. Returns the child process;
 *  the caller pipes .stdout to the HTTP response and kills it on disconnect. */
export function streamTranscode(src, { maxH = 1080 } = {}) {
  const args = [
    '-hide_banner', '-nostdin',
    '-vaapi_device', VAAPI_DEVICE,
    '-i', src,
    '-vf', vf(maxH),
    '-c:v', 'h264_vaapi', '-profile:v', 'high', '-qp', '22',
    '-c:a', 'aac', '-b:a', '192k', '-ac', '2',
    '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    'pipe:1'
  ];
  return spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'ignore'] });
}

/** A process's output as a web stream. Data can still be on its way when the viewer
 *  leaves; adding it to a cancelled stream would throw and take the server down. */
export function processStream(proc) {
  let open = true;
  return new ReadableStream({
    start(controller) {
      const finish = () => { if (open) { open = false; controller.close(); } };
      proc.stdout.on('data', (chunk) => {
        if (!open) return;
        controller.enqueue(chunk);
        if (controller.desiredSize <= 0) proc.stdout.pause();
      });
      proc.stdout.on('end', finish);
      proc.stdout.on('error', finish);
      proc.on('error', finish);                              // ffmpeg missing, or wouldn't start
    },
    pull() { proc.stdout.resume(); },
    cancel() { open = false; proc.kill('SIGKILL'); }
  });
}
