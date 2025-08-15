import { Streamer, playStream, prepareStream } from "@dank074/discord-video-stream";
import { Client, StageChannel } from "discord.js-selfbot-v13";
import config from "./config.json" with { type: "json" };

const streamer = new Streamer(new Client());

// ready event
streamer.client.on("ready", () => {
    console.log(`--- ${streamer.client.user?.tag} is ready ---`);
});

let controller: AbortController;

// message event
streamer.client.on("messageCreate", async (msg) => {
    if (msg.author.bot) return;
    if (!msg.guild) return; // Ignore DMs

    if (!config.acceptedAuthors.includes(msg.author.id)) return;

    if (!msg.content) return;

    if (msg.content.startsWith("$play-live")) {
        const args = parseArgs(msg.content);
        if (!args) return;

        const channel = msg.author.voice?.channel;

        if (!channel) return;

        console.log(`Attempting to join voice channel ${msg.guildId}/${channel.id}`);
        await streamer.joinVoice(msg.guildId!, channel.id);

        if (channel instanceof StageChannel) {
            await streamer.client.user?.voice?.setSuppressed(false);
        }

        controller?.abort();
        controller = new AbortController();

        const stream = prepareStream(
            args.url,
            {
                useVLC: true,
                bitrateVideo: 2000,
                bitrateAudio: 128,
                width: 1920,
                height: 1080,
                frameRate: 29.97,
                videoCodec: "H264",
                minimizeLatency: true, // Enable latency optimization
                hardwareAcceleratedDecoding: true
            },
            controller.signal
        );
        // command.on("error", (err) => {
        //     console.log("An error happened with ffmpeg");
        //     console.log(err);
        // });
        await playStream(stream.output, streamer, {
            type: "go-live", // Force camera mode for now to avoid go-live issues
            readrateInitialBurst: 1 // Reduce initial burst to 1 second
        }, controller.signal).catch(() => controller.abort());
    } else if (msg.content.startsWith("$disconnect")) {
        controller?.abort();
        streamer.leaveVoice();
    } else if (msg.content.startsWith("$stop-stream")) {
        controller?.abort();
    }
});

// login
streamer.client.login(config.token);

function parseArgs(message: string): Args | undefined {
    const args = message.split(" ");
    if (args.length < 2) return;

    const url = args[1];

    return { url };
}

type Args = {
    url: string;
};
