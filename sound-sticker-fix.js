import { createCipheriv, createHmac, timingSafeEqual } from "node:crypto";
import {
  generateWAMessage,
  getMediaKeys,
  prepareWAMessageMedia,
  proto
} from "@whiskeysockets/baileys";
import {
  createSoundSticker,
  injectWhatsAppExif,
  installSoundStickerCodec,
  registerPendingSoundSticker
} from "wa-sound-sticker";

const AUDIO_MIME = "audio/ogg; codecs=opus";
const SIDECAR_CHUNK_BYTES = 64 * 1024;

async function buildAudioStreamingSidecar(audioBuffer, audioMessage) {
  if (!Buffer.isBuffer(audioBuffer) || !audioBuffer.length) {
    throw new Error("Encoded Ogg/Opus audio is empty.");
  }
  if (!audioMessage?.mediaKey || !audioMessage?.fileEncSha256) {
    throw new Error("WhatsApp did not return the audio media keys.");
  }

  const keys = await getMediaKeys(Buffer.from(audioMessage.mediaKey), "audio");
  const { iv, cipherKey, macKey } = keys || {};
  if (!iv || !cipherKey || !macKey) {
    throw new Error("Could not derive WhatsApp audio encryption keys.");
  }

  const cipher = createCipheriv("aes-256-cbc", cipherKey, iv);
  const encryptedBytes = Buffer.concat([cipher.update(audioBuffer), cipher.final()]);
  const mediaMac = createHmac("sha256", macKey)
    .update(iv)
    .update(encryptedBytes)
    .digest()
    .subarray(0, 10);
  const encryptedHash = createHmac("sha256", Buffer.alloc(0))
    .update(Buffer.concat([encryptedBytes, mediaMac]))
    .digest();

  const expectedHash = Buffer.from(audioMessage.fileEncSha256);
  if (encryptedHash.length !== expectedHash.length || !timingSafeEqual(encryptedHash, expectedHash)) {
    throw new Error("Uploaded audio checksum did not match the generated audio.");
  }

  const sidecarParts = [];
  for (let offset = 0; offset < encryptedBytes.length; offset += SIDECAR_CHUNK_BYTES) {
    const previousBlock = offset === 0
      ? Buffer.from(iv)
      : encryptedBytes.subarray(offset - 16, offset);
    const chunk = encryptedBytes.subarray(offset, offset + SIDECAR_CHUNK_BYTES);
    sidecarParts.push(
      createHmac("sha256", macKey)
        .update(previousBlock)
        .update(chunk)
        .digest()
        .subarray(0, 10)
    );
  }
  return Buffer.concat(sidecarParts);
}

export async function sendSoundSticker(sock, jid, options = {}) {
  if (!sock?.relayMessage || !sock?.waUploadToServer) {
    throw new Error("WhatsApp socket is not ready to send media.");
  }

  installSoundStickerCodec(proto);

  const media = await createSoundSticker({
    filePath: options.filePath,
    audioPath: options.audioPath,
    audioUrl: options.audioUrl,
    useVideoAudio: options.useVideoAudio,
    emojis: options.emojis || ["🔊"],
    packName: options.packName || "PRADEEP KMT",
    publisher: options.publisher || "",
    fit: options.fit || "contain",
    startSec: options.startSec,
    durationSec: options.durationSec,
    maxDurationSec: options.maxDurationSec
  });

  if (!media.audioBuffer) {
    throw new Error("No audio track was found in the source video.");
  }
  if (media.audioBuffer.length > 950000 || media.webpBuffer.length > 950000) {
    throw new Error("Sticker media is above WhatsApp's safe size limit.");
  }

  // Keep the generated sticker metadata, but omit sound-sha256 from EXIF.
  // The linked audio attachment is authenticated by WhatsApp's media hashes.
  const stickerMeta = { ...(media.exifMeta || {}) };
  delete stickerMeta["sound-sha256"];
  const stickerBuffer = injectWhatsAppExif(media.webpBuffer, stickerMeta);

  const audioPrepared = await prepareWAMessageMedia({
    audio: media.audioBuffer,
    mimetype: AUDIO_MIME,
    ptt: false
  }, {
    upload: sock.waUploadToServer,
    logger: options.logger || sock.logger,
    jid,
    mediaUploadTimeoutMs: options.mediaUploadTimeoutMs || 60000
  });

  const audioMessage = audioPrepared?.audioMessage;
  if (!audioMessage) {
    throw new Error("WhatsApp did not prepare the sticker audio attachment.");
  }
  audioMessage.seconds = Math.max(1, Math.ceil(Number(media.audioSeconds) || 1));
  audioMessage.mimetype = AUDIO_MIME;
  audioMessage.ptt = false;
  audioMessage.streamingSidecar = await buildAudioStreamingSidecar(media.audioBuffer, audioMessage);

  const userJid = sock.authState?.creds?.me?.id || sock.user?.id;
  if (!userJid) {
    throw new Error("WhatsApp account is not authenticated.");
  }

  const message = await generateWAMessage(jid, {
    sticker: stickerBuffer,
    mimetype: "image/webp",
    isAnimated: true,
    width: media.width || 512,
    height: media.height || 512
  }, {
    userJid,
    upload: sock.waUploadToServer,
    logger: options.logger || sock.logger,
    mediaUploadTimeoutMs: options.mediaUploadTimeoutMs || 60000
  });

  const stickerMessage = message.message?.stickerMessage;
  if (!stickerMessage || !message.key?.id) {
    throw new Error("WhatsApp did not build the sticker message.");
  }

  stickerMessage.isAnimated = true;
  const audioBytes = proto.Message.AudioMessage.encode(audioMessage).finish();
  registerPendingSoundSticker(stickerMessage, {
    audioBytes,
    premium: 0,
    emojis: (media.emojis || ["🔊"]).join("")
  });

  await sock.relayMessage(jid, message.message, {
    messageId: message.key.id
  });

  return {
    messageId: message.key.id,
    hasAudio: true,
    audioSeconds: audioMessage.seconds,
    webpBytes: stickerBuffer.length,
    audioBytes: media.audioBuffer.length,
    soundSha256: null
  };
}
