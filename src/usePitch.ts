import { useEffect, useState } from "react";
import { Platform } from "react-native";
import { AudioManager, AudioRecorder } from "react-native-audio-api";
import { analyzePitch, IOS_RMS_HOLD, IOS_RMS_OPEN, RMS_GATE, stablePitch } from "./lib/pitch";

export type PitchStatus = "idle" | "requesting" | "denied" | "missing" | "listening";

export type PitchReading = {
  status: PitchStatus;
  message: string | null;
  rms: number;
  hz: number | null;
  liveHz: number | null;
};

const empty: PitchReading = { status: "idle", message: null, rms: 0, hz: null, liveHz: null };
const WINDOW = 4096;
const REQUESTED_RATE = 44100;

let recorder: AudioRecorder | null = null;

function getRecorder() {
  if (!recorder) recorder = new AudioRecorder();
  return recorder;
}

function granted(status: unknown) {
  return String(status).toLowerCase() === "granted";
}

async function openMic(): Promise<"ok" | "denied"> {
  // "default" keeps iOS AGC on. "measurement" disables it and yields raw
  // levels 10-20 dB quieter than Android, so a piano on iPad never clears the gate.
  AudioManager.setAudioSessionOptions({
    iosCategory: "playAndRecord",
    iosMode: "default",
    iosOptions: ["defaultToSpeaker", "allowBluetoothA2DP"],
  });
  await AudioManager.setAudioSessionActivity(true);
  let status: unknown = await AudioManager.requestRecordingPermissions();
  const check = (
    AudioManager as { checkRecordingPermissions?: () => Promise<unknown> }
  ).checkRecordingPermissions;
  if (!granted(status) && check) status = await check();
  return granted(status) ? "ok" : "denied";
}

function takeFrame(
  stash: Float32Array<ArrayBufferLike>,
  chunk: Float32Array<ArrayBufferLike>,
): { stash: Float32Array<ArrayBufferLike>; frame: Float32Array<ArrayBufferLike> | null } {
  if (chunk.length >= WINDOW && stash.length === 0) {
    return { frame: chunk.slice(0, WINDOW), stash: chunk.slice(WINDOW) };
  }
  const merged = new Float32Array(stash.length + chunk.length);
  merged.set(stash);
  merged.set(chunk, stash.length);
  if (merged.length < WINDOW) return { frame: null, stash: merged };
  return { frame: merged.slice(0, WINDOW), stash: merged.slice(WINDOW) };
}

export function usePitch(enabled: boolean): PitchReading {
  const [reading, setReading] = useState<PitchReading>(empty);

  useEffect(() => {
    if (!enabled) {
      setReading(empty);
      return;
    }

    let cancelled = false;
    let stash: Float32Array<ArrayBufferLike> = new Float32Array(0);
    const history: number[] = [];
    let misses = 0;
    let streak = 0;
    let held = false;
    const rec = getRecorder();

    setReading({ status: "requesting", message: null, rms: 0, hz: null, liveHz: null });

    rec.onAudioReady({ sampleRate: REQUESTED_RATE, bufferLength: WINDOW, channelCount: 1 }, ({ buffer }) => {
      if (cancelled) return;
      const channel = buffer.getChannelData(0);
      const next = takeFrame(stash, channel);
      stash = next.stash;
      if (!next.frame) return;
      const rate = buffer.sampleRate || REQUESTED_RATE;
      const minRms = Platform.OS === "ios" ? (held ? IOS_RMS_HOLD : IOS_RMS_OPEN) : RMS_GATE;
      const frame = analyzePitch(next.frame, rate, minRms);
      held = frame.tonal;
      if (frame.tonal && frame.frequency) {
        history.push(frame.frequency);
        if (history.length > 6) history.shift();
        misses = 0;
        streak += 1;
      } else {
        misses += 1;
        streak = 0;
        if (misses > 2) history.length = 0;
      }
      const hz = stablePitch(history);
      const liveHz =
        frame.tonal && frame.frequency && (streak >= 2 || hz != null) ? frame.frequency : hz;
      setReading({
        status: "listening",
        message: null,
        rms: Math.min(1, frame.rms * 4),
        hz,
        liveHz,
      });
    });

    void (async () => {
      try {
        const permission = await openMic();
        if (cancelled) return;
        if (permission !== "ok") {
          setReading({
            status: "denied",
            message: "Microphone is blocked. Allow it in Settings, then try again.",
            rms: 0,
            hz: null,
            liveHz: null,
          });
          return;
        }
        try {
          rec.disableFileOutput();
        } catch {
          // already off
        }
        await rec.start();
        if (cancelled && rec.isRecording()) void rec.stop();
      } catch {
        if (cancelled) return;
        setReading({
          status: "missing",
          message: "The microphone could not start.",
          rms: 0,
          hz: null,
          liveHz: null,
        });
      }
    })();

    return () => {
      cancelled = true;
      try {
        rec.clearOnAudioReady();
      } catch {
        // ignore
      }
      if (rec.isRecording()) void rec.stop();
    };
  }, [enabled]);

  return reading;
}
