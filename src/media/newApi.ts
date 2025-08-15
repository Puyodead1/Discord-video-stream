import Log from "debug-level";
import ffmpeg from "fluent-ffmpeg";
import { spawn } from "node:child_process";
import { PassThrough, type Readable } from "node:stream";
import pDebounce from "p-debounce";
import sharp from "sharp";
import * as zmq from "zeromq";
import { isFiniteNonZero } from "../utils.js";
import { AudioStream } from "./AudioStream.js";
import { AVCodecID } from "./LibavCodecId.js";
import { createDecoder } from "./LibavDecoder.js";
import { demux } from "./LibavDemuxer.js";
import { VideoStream } from "./VideoStream.js";

import LibAV from "@lng2004/libav.js-variant-webcodecs-avf-with-decoders";
import type { MediaUdp, Streamer } from "../client/index.js";
import type { SupportedVideoCodec } from "../utils.js";

export type EncoderOptions = {
    /**
     * Use VLC instead of ffmpeg for DVD/Blu-ray sources
     * When enabled, the input should be 'dvd://' or 'bluray://path'
     */
    useVLC: boolean;

    /**
     * Disable video transcoding
     * If enabled, all video related settings have no effects, and the input
     * video stream is used as-is.
     *
     * You need to ensure that the video stream has the right properties
     * (keyframe every 1s, B-frames disabled). Failure to do so will result in
     * a glitchy stream, or degraded performance
     */
    noTranscoding: boolean;

    /**
     * Video width
     */
    width: number;

    /**
     * Video height
     */
    height: number;

    /**
     * Video frame rate
     */
    frameRate?: number;

    /**
     * Video codec
     */
    videoCodec: SupportedVideoCodec;

    /**
     * Video average bitrate in kbps
     */
    bitrateVideo: number;

    /**
     * Video max bitrate in kbps
     */
    bitrateVideoMax: number;

    /**
     * Audio bitrate in kbps
     */
    bitrateAudio: number;

    /**
     * Enable audio output
     */
    includeAudio: boolean;

    /**
     * Enable hardware accelerated decoding
     */
    hardwareAcceleratedDecoding: boolean;

    /**
     * Add some options to minimize latency
     */
    minimizeLatency: boolean;

    /**
     * Preset for x264 and x265
     */
    h26xPreset:
        | "ultrafast"
        | "superfast"
        | "veryfast"
        | "faster"
        | "fast"
        | "medium"
        | "slow"
        | "slower"
        | "veryslow"
        | "placebo";

    /**
     * Custom headers for HTTP requests
     */
    customHeaders: Record<string, string>;

    /**
     * Custom ffmpeg flags/options to pass directly to ffmpeg
     */
    customFfmpegFlags: string[];

    /**
     * Custom VLC options to pass directly to VLC
     */
    customVlcFlags: string[];
};

export type Controller = {
    volume: number;
    setVolume(newVolume: number): Promise<boolean>;
};

function createVLCCommand(input: string, options: EncoderOptions, cancelSignal?: AbortSignal) {
    const output = new PassThrough();

    // Fix DVD input format
    let processedInput = input;
    if (input.includes("dvd://")) {
        // Normalize DVD path - VLC expects dvd:/// format
        processedInput = input
            .replace(/dvd:\/\/\/([A-Z]:)\/#(\d+)/, "dvd:///$1/#$2")
            .replace(/dvd:\/\/\/([A-Z]:)/, "dvd:///$1/");
    }

    // Build VLC transcoding options
    const transcodeOptions = [];

    // Video options - always include video transcoding for DVD sources
    transcodeOptions.push(`vcodec=${options.videoCodec.toLowerCase()}`);
    transcodeOptions.push(`vb=${options.bitrateVideo}`);

    if (options.width > 0 && options.height > 0) {
        transcodeOptions.push(`width=${options.width}`);
        transcodeOptions.push(`height=${options.height}`);
    }

    if (options.frameRate) {
        transcodeOptions.push(`fps=${options.frameRate}`);
        transcodeOptions.push(`vf=fps=${options.frameRate}`); // Force frame rate conversion
    } else {
        transcodeOptions.push("fps=25"); // Default to 25fps if not specified
        transcodeOptions.push("vf=fps=25"); // Force 25fps conversion
    }

    // Add important H.264 options for streaming compatibility
    if (options.videoCodec.toLowerCase() === "h264") {
        transcodeOptions.push("keyint=30"); // Keyframe every 30 frames (1 second at 30fps)
        transcodeOptions.push("bframes=0"); // No B-frames for lower latency
        transcodeOptions.push("profile=baseline"); // Use baseline profile for compatibility
        transcodeOptions.push("level=3.1"); // Specify H.264 level
    }

    // // Audio options
    // if (options.includeAudio) {
    //     transcodeOptions.push("acodec=opus");
    //     transcodeOptions.push(`ab=${options.bitrateAudio}`);
    //     transcodeOptions.push("channels=2");
    //     transcodeOptions.push("samplerate=48000");
    // } else {
    //     transcodeOptions.push("acodec=none");
    // }

    transcodeOptions.push("acodec=none");

    // Build VLC arguments
    const vlcArgs = [
        processedInput,
        "--intf",
        "dummy",
        "--no-video-title-show",
        "--quiet",
        "--sout-mux-caching",
        "0", // Reduce muxer caching
    ];

    // Hardware acceleration
    if (options.hardwareAcceleratedDecoding) {
        vlcArgs.push("--avcodec-hw=any");
    }

    // Latency optimization
    if (options.minimizeLatency) {
        vlcArgs.push(
            "--live-caching=0",
            "--disc-caching=300", // Small cache for DVD (can't be 0)
            "--network-caching=0",
            "--sout-mux-caching=0",
            "--sout-transcode-threads=1", // Use single thread for consistent timing
            "--no-drop-late-frames", // Don't drop frames to maintain timing
            "--no-skip-frames" // Don't skip frames to maintain timing
        );
    }

    // DVD specific options
    if (processedInput.includes("dvd://")) {
        vlcArgs.push(
            "--start-time=0" // Start from beginning
        );
    }

    // Build sout string with better options
    const soutParts = [];

    if (transcodeOptions.length > 0) {
        soutParts.push(`transcode{${transcodeOptions.join(",")}}`);
    }

    // Use matroska format to match what ffmpeg pipeline expects
    // This should be more compatible with the downstream processing
    soutParts.push("std{access=file,mux=mkv,dst=-}");

    vlcArgs.push("--sout", `#${soutParts.join(":")}`);

    // Add custom VLC flags
    if (options.customVlcFlags && options.customVlcFlags.length > 0) {
        vlcArgs.push(...options.customVlcFlags);
    }

    console.log("VLC command arguments:", vlcArgs.join(" "));

    // Spawn VLC process
    const vlcProcess = spawn("vlc", vlcArgs, {
        stdio: ["ignore", "pipe", "pipe"],
        // Add environment variables for better compatibility
        env: {
            ...process.env,
            VLC_VERBOSE: "0", // Reduce verbosity
        },
    });

    // Pipe stdout immediately without delay
    if (vlcProcess.stdout) {
        vlcProcess.stdout.pipe(output);
    }

    // // Monitor output stream events

    output.on("end", () => {
        console.log("VLC output stream ended");
    });

    // Error handling with better logging
    const promise = new Promise<void>((resolve, reject) => {
        vlcProcess.on("error", (err) => {
            if (cancelSignal?.aborted) {
                reject(cancelSignal.reason);
            } else {
                reject(new Error(`VLC process error: ${err.message}`));
            }
        });

        vlcProcess.on("exit", (code, signal) => {
            if (cancelSignal?.aborted) {
                console.log("VLC process was cancelled via abort signal");
                return;
            }

            if (code === 0) {
                resolve();
            } else {
                reject(new Error(`VLC exited with code ${code}, signal ${signal}`));
            }
        });

        // Enhanced stderr handling for debugging
        let stderrOutput = "";
        vlcProcess.stderr?.on("data", (data) => {
            const output = data.toString();
            stderrOutput += output;
            console.error("VLC stderr:", output);

            // Check for specific DVD errors
            if (output.includes("no suitable access module") || output.includes("cannot open DVD")) {
                reject(new Error(`DVD access error: ${output}`));
            }
        });

        vlcProcess.stdout?.on("end", () => {
            console.log("VLC stdout stream ended");
        });

        // Timeout handling for stuck processes - increased timeout
        // const timeout = setTimeout(() => {
        //     if (!vlcProcess.killed) {
        //         console.warn("VLC process seems stuck, terminating...");
        //         vlcProcess.kill("SIGTERM");
        //     }
        // }, 60000); // 60 second timeout instead of 30

        // vlcProcess.on("exit", () => clearTimeout(timeout));
    });

    promise.catch(() => {});

    // Enhanced cancellation handling
    cancelSignal?.addEventListener(
        "abort",
        () => {
            console.log("Cancelling VLC process...");
            vlcProcess.kill("SIGTERM");
            setTimeout(() => {
                if (!vlcProcess.killed) {
                    console.log("Force killing VLC process...");
                    vlcProcess.kill("SIGKILL");
                }
            }, 5000);
        },
        { once: true }
    );

    return {
        process: vlcProcess,
        output,
        promise,
        controller: {
            get volume() {
                return 1;
            },
            async setVolume(newVolume: number) {
                console.warn("Volume control not yet implemented for VLC");
                return false;
            },
        } satisfies Controller,
    };
}

export function prepareStream(
    input: string | Readable,
    options: Partial<EncoderOptions> = {},
    cancelSignal?: AbortSignal
) {
    cancelSignal?.throwIfAborted();
    const defaultOptions = {
        useVLC: false,
        noTranscoding: false,
        // negative values = resize by aspect ratio, see https://trac.ffmpeg.org/wiki/Scaling
        width: -2,
        height: -2,
        frameRate: undefined,
        videoCodec: "H264",
        bitrateVideo: 5000,
        bitrateVideoMax: 7000,
        bitrateAudio: 128,
        includeAudio: true,
        hardwareAcceleratedDecoding: false,
        minimizeLatency: false,
        h26xPreset: "ultrafast",
        customHeaders: {
            "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Safari/537.3",
            Connection: "keep-alive",
        },
        customFfmpegFlags: [],
        customVlcFlags: [],
    } satisfies EncoderOptions;

    function mergeOptions(opts: Partial<EncoderOptions>) {
        return {
            useVLC: opts.useVLC ?? defaultOptions.useVLC,

            noTranscoding: opts.noTranscoding ?? defaultOptions.noTranscoding,

            width: isFiniteNonZero(opts.width) ? Math.round(opts.width) : defaultOptions.width,

            height: isFiniteNonZero(opts.height) ? Math.round(opts.height) : defaultOptions.height,

            frameRate:
                isFiniteNonZero(opts.frameRate) && opts.frameRate > 0 ? opts.frameRate : defaultOptions.frameRate,

            videoCodec: opts.videoCodec ?? defaultOptions.videoCodec,

            bitrateVideo:
                isFiniteNonZero(opts.bitrateVideo) && opts.bitrateVideo > 0
                    ? Math.round(opts.bitrateVideo)
                    : defaultOptions.bitrateVideo,

            bitrateVideoMax:
                isFiniteNonZero(opts.bitrateVideoMax) && opts.bitrateVideoMax > 0
                    ? Math.round(opts.bitrateVideoMax)
                    : defaultOptions.bitrateVideoMax,

            bitrateAudio:
                isFiniteNonZero(opts.bitrateAudio) && opts.bitrateAudio > 0
                    ? Math.round(opts.bitrateAudio)
                    : defaultOptions.bitrateAudio,

            includeAudio: opts.includeAudio ?? defaultOptions.includeAudio,

            hardwareAcceleratedDecoding: opts.hardwareAcceleratedDecoding ?? defaultOptions.hardwareAcceleratedDecoding,

            minimizeLatency: opts.minimizeLatency ?? defaultOptions.minimizeLatency,

            h26xPreset: opts.h26xPreset ?? defaultOptions.h26xPreset,

            customHeaders: {
                ...defaultOptions.customHeaders,
                ...opts.customHeaders,
            },

            customFfmpegFlags: opts.customFfmpegFlags ?? defaultOptions.customFfmpegFlags,

            customVlcFlags: opts.customVlcFlags ?? defaultOptions.customVlcFlags,
        } satisfies EncoderOptions;
    }

    const mergedOptions = mergeOptions(options);

    // Check if we should use VLC
    if (mergedOptions.useVLC && typeof input === "string") {
        return createVLCCommand(input, mergedOptions, cancelSignal);
    }

    // Original ffmpeg code follows...
    let isHttpUrl = false;
    let isHls = false;

    if (typeof input === "string") {
        isHttpUrl = input.startsWith("http") || input.startsWith("https");
        isHls = input.includes("m3u");
    }

    const output = new PassThrough();

    // command creation
    const command = ffmpeg(input).addOption("-loglevel", "0");

    // input options
    const { hardwareAcceleratedDecoding, minimizeLatency, customHeaders } = mergedOptions;
    if (hardwareAcceleratedDecoding) command.inputOption("-hwaccel", "auto");

    if (minimizeLatency) {
        command.addOptions(["-fflags nobuffer", "-analyzeduration 0"]);
    }

    if (isHttpUrl) {
        command.inputOption(
            "-headers",
            Object.entries(customHeaders)
                .map(([k, v]) => `${k}: ${v}`)
                .join("\r\n")
        );
        if (!isHls) {
            command.inputOptions([
                "-reconnect 1",
                "-reconnect_at_eof 1",
                "-reconnect_streamed 1",
                "-reconnect_delay_max 4294",
            ]);
        }
    }

    // general output options
    command.output(output).outputFormat("matroska");

    // video setup
    const { noTranscoding, width, height, frameRate, bitrateVideo, bitrateVideoMax, videoCodec, h26xPreset } =
        mergedOptions;
    command.addOutputOption("-map 0:v");

    if (noTranscoding) {
        command.videoCodec("copy");
    } else {
        command.videoFilter(`scale=${width}:${height}`);

        if (frameRate) command.fpsOutput(frameRate);

        command.addOutputOption([
            "-b:v",
            `${bitrateVideo}k`,
            "-maxrate:v",
            `${bitrateVideoMax}k`,
            "-bf",
            "0",
            "-pix_fmt",
            "yuv420p",
            "-force_key_frames",
            "expr:gte(t,n_forced*1)",
        ]);

        switch (videoCodec) {
            case "AV1":
                command.videoCodec("libsvtav1");
                break;
            case "VP8":
                command.videoCodec("libvpx").outputOption("-deadline", "realtime");
                break;
            case "VP9":
                command.videoCodec("libvpx-vp9").outputOption("-deadline", "realtime");
                break;
            case "H264":
                command
                    .videoCodec("libx264")
                    .outputOptions(["-tune zerolatency", `-preset ${h26xPreset}`, "-profile:v baseline"]);
                break;
            case "H265":
                command
                    .videoCodec("libx265")
                    .outputOptions(["-tune zerolatency", `-preset ${h26xPreset}`, "-profile:v main"]);
                break;
        }
    }

    // audio setup
    const { includeAudio, bitrateAudio } = mergedOptions;
    if (includeAudio)
        command
            .addOutputOption("-map 0:a?")
            .audioChannels(2)
            /*
             * I don't have much surround sound material to test this with,
             * if you do and you have better settings for this, feel free to
             * contribute!
             */
            .addOutputOption("-lfe_mix_level 1")
            .audioFrequency(48000)
            .audioCodec("libopus")
            .audioBitrate(`${bitrateAudio}k`)
            .audioFilters("volume@internal_lib=1.0");

    // Add custom ffmpeg flags
    if (mergedOptions.customFfmpegFlags && mergedOptions.customFfmpegFlags.length > 0) {
        command.addOptions(mergedOptions.customFfmpegFlags);
    }

    // realtime control mechanism
    const zmqAudio = "tcp://localhost:42069";
    const zmqAudioClient = new zmq.Request({ sendTimeout: 5000, receiveTimeout: 5000 });

    if (includeAudio) {
        command.audioFilters(`azmq=b=${zmqAudio.replaceAll(":", "\\\\:")}`);
        output.once("data", () => {
            zmqAudioClient.connect(zmqAudio);
        });
    }

    // exit handling
    const promise = new Promise<void>((resolve, reject) => {
        command.on("error", (err) => {
            if (cancelSignal?.aborted)
                /**
                 * fluent-ffmpeg might throw an error when SIGTERM is sent to
                 * the process, so we check if the abort signal is triggered
                 * and throw that instead
                 */
                reject(cancelSignal.reason);
            else reject(err);
        });
        command.on("end", () => resolve());
    });
    promise.catch(() => {});
    cancelSignal?.addEventListener("abort", () => command.kill("SIGTERM"), { once: true });
    command.run();

    let currentVolume = 1;
    return {
        command,
        output,
        promise,
        controller: {
            get volume() {
                return currentVolume;
            },
            async setVolume(newVolume: number) {
                if (newVolume < 0) return false;
                try {
                    await zmqAudioClient.send(`volume@internal_lib volume ${newVolume}`);
                    const [res] = await zmqAudioClient.receive();
                    if (res.toString("utf-8") !== "0 Error number 0 occurred") return false;
                    currentVolume = newVolume;
                    return true;
                } catch {
                    return false;
                }
            },
        } satisfies Controller,
    };
}

export type PlayStreamOptions = {
    /**
     * Set stream type as "Go Live" or camera stream
     */
    type: "go-live" | "camera";

    /**
     * Override video width sent to Discord.
     *
     * DO NOT SPECIFY UNLESS YOU KNOW WHAT YOU'RE DOING!
     */
    width: number;

    /**
     * Override video height sent to Discord.
     *
     * DO NOT SPECIFY UNLESS YOU KNOW WHAT YOU'RE DOING!
     */
    height: number;

    /**
     * Override video frame rate sent to Discord.
     *
     * DO NOT SPECIFY UNLESS YOU KNOW WHAT YOU'RE DOING!
     */
    frameRate: number;

    /**
     * Same as ffmpeg's `readrate_initial_burst` command line flag
     *
     * See https://ffmpeg.org/ffmpeg.html#:~:text=%2Dreadrate_initial_burst
     */
    readrateInitialBurst: number | undefined;

    /**
     * Enable stream preview from input stream (experimental)
     */
    streamPreview: boolean;
};

export async function playStream(
    input: Readable,
    streamer: Streamer,
    options: Partial<PlayStreamOptions> = {},
    cancelSignal?: AbortSignal
) {
    const logger = new Log("playStream");
    cancelSignal?.throwIfAborted();
    if (!streamer.voiceConnection) throw new Error("Bot is not connected to a voice channel");

    logger.debug("Initializing demuxer");
    const { video, audio } = await demux(input);
    cancelSignal?.throwIfAborted();

    if (!video) throw new Error("No video stream in media");

    const cleanupFuncs: (() => unknown)[] = [];
    const videoCodecMap: Record<number, SupportedVideoCodec> = {
        [AVCodecID.AV_CODEC_ID_H264]: "H264",
        [AVCodecID.AV_CODEC_ID_H265]: "H265",
        [AVCodecID.AV_CODEC_ID_VP8]: "VP8",
        [AVCodecID.AV_CODEC_ID_VP9]: "VP9",
        [AVCodecID.AV_CODEC_ID_AV1]: "AV1",
    };
    const defaultOptions = {
        type: "go-live",
        width: video.width,
        height: video.height,
        frameRate: video.framerate_num / video.framerate_den,
        readrateInitialBurst: undefined,
        streamPreview: false,
    } satisfies PlayStreamOptions;

    function mergeOptions(opts: Partial<PlayStreamOptions>) {
        return {
            type: opts.type ?? defaultOptions.type,

            width: isFiniteNonZero(opts.width) && opts.width > 0 ? Math.round(opts.width) : defaultOptions.width,

            height: isFiniteNonZero(opts.height) && opts.height > 0 ? Math.round(opts.height) : defaultOptions.height,

            frameRate: Math.round(
                isFiniteNonZero(opts.frameRate) && opts.frameRate > 0
                    ? Math.round(opts.frameRate)
                    : defaultOptions.frameRate
            ),

            readrateInitialBurst:
                isFiniteNonZero(opts.readrateInitialBurst) && opts.readrateInitialBurst > 0
                    ? opts.readrateInitialBurst
                    : defaultOptions.readrateInitialBurst,

            streamPreview: opts.streamPreview ?? defaultOptions.streamPreview,
        } satisfies PlayStreamOptions;
    }

    const mergedOptions = mergeOptions(options);
    logger.debug({ options: mergedOptions }, "Merged options");

    let udp: MediaUdp;
    let stopStream: () => unknown;
    if (mergedOptions.type === "go-live") {
        try {
            const streamCreatePromise = streamer.createStream();
            const timeoutPromise = new Promise<never>((_, reject) => {
                setTimeout(() => reject(new Error("Stream creation timeout after 10 seconds")), 10000);
            });
            udp = await Promise.race([streamCreatePromise, timeoutPromise]);
            stopStream = () => streamer.stopStream();
        } catch (error) {
            return Promise.reject(new Error("Failed to create go-live stream"));
        }
    } else {
        udp = streamer.voiceConnection.udp;
        streamer.signalVideo(true);
        stopStream = () => streamer.signalVideo(false);
    }
    udp.setPacketizer(videoCodecMap[video.codec]);
    udp.mediaConnection.setSpeaking(true);
    udp.mediaConnection.setVideoAttributes(true, {
        width: mergedOptions.width,
        height: mergedOptions.height,
        fps: mergedOptions.frameRate,
    });

    const vStream = new VideoStream(udp, false); // Don't disable sleep completely

    video.stream.pipe(vStream);
    if (audio) {
        const aStream = new AudioStream(udp);
        audio.stream.pipe(aStream);
        vStream.syncStream = aStream;

        const burstTime = mergedOptions.readrateInitialBurst;
        if (typeof burstTime === "number") {
            vStream.sync = false;
            vStream.noSleep = aStream.noSleep = true;
            const stopBurst = (pts: number) => {
                if (pts < burstTime * 1000) return;
                vStream.sync = true;
                vStream.noSleep = aStream.noSleep = false;
                vStream.off("pts", stopBurst);
            };
            vStream.on("pts", stopBurst);
        }
    } else {
        // For video-only streams, use controlled timing instead of no sleep
        vStream.noSleep = false;
        vStream.sync = true;
    }
    if (mergedOptions.streamPreview && mergedOptions.type === "go-live") {
        (async () => {
            const logger = new Log("playStream:preview");
            logger.debug("Initializing decoder for stream preview");
            const decoder = await createDecoder(video.codec, video.codecpar);
            if (!decoder) {
                logger.warn("Failed to initialize decoder. Stream preview will be disabled");
                return;
            }
            cleanupFuncs.push(() => {
                logger.debug("Freeing decoder");
                decoder.free();
            });
            const updatePreview = pDebounce.promise(async (packet: LibAV.Packet) => {
                if (!(packet.flags !== undefined && packet.flags & LibAV.AV_PKT_FLAG_KEY)) return;
                const decodeStart = performance.now();
                const [frame] = await decoder.decode([packet]).catch(() => []);
                if (!frame) return;
                const decodeEnd = performance.now();
                logger.debug(`Decoding a frame took ${decodeEnd - decodeStart}ms`);

                return sharp(frame.data, {
                    raw: {
                        width: frame.width ?? 0,
                        height: frame.height ?? 0,
                        channels: 4,
                    },
                })
                    .resize(1024, 576, { fit: "inside" })
                    .jpeg()
                    .toBuffer()
                    .then((image) => streamer.setStreamPreview(image))
                    .catch(() => {});
            });
            video.stream.on("data", updatePreview);
            cleanupFuncs.push(() => video.stream.off("data", updatePreview));
        })();
    }
    return new Promise<void>((resolve, reject) => {
        cleanupFuncs.push(() => {
            stopStream();
            udp.mediaConnection.setSpeaking(false);
            udp.mediaConnection.setVideoAttributes(false);
        });
        let cleanedUp = false;
        const cleanup = () => {
            if (cleanedUp) return;
            cleanedUp = true;
            for (const f of cleanupFuncs) f();
        };
        cancelSignal?.addEventListener(
            "abort",
            () => {
                cleanup();
                reject(cancelSignal.reason);
            },
            { once: true }
        );
        vStream.once("finish", () => {
            if (cancelSignal?.aborted) return;
            cleanup();
            resolve();
        });
    }).catch(() => {});
}
