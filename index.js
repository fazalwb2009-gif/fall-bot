const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, downloadContentFromMessage } = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const pino = require('pino');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');

// Mengatur path ffmpeg dari installer
ffmpeg.setFfmpegPath(ffmpegInstaller.path);

// Server HTTP agar panel bot hosting mendeteksi bot tetap aktif (port web)
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Bot WhatsApp Aktif!\n');
}).listen(PORT, () => {
    console.log(`Web server berjalan di port ${PORT}`);
});

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState('session');

    const sock = makeWASocket({
        logger: pino({ level: 'silent' }),
        auth: state
    });

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;
        
        // Memunculkan QR Code langsung di console panel hosting
        if (qr) {
            console.log('Scan QR Code di bawah ini untuk login WhatsApp:');
            qrcode.generate(qr, { small: true });
        }

        if (connection === 'open') {
            console.log('✅ Bot WhatsApp berhasil terhubung ke server!');
        } else if (connection === 'close') {
            const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log('⚠️ Koneksi terputus, mencoba menghubungkan kembali...', shouldReconnect);
            
            if (shouldReconnect) {
                startBot();
            }
        }
    });

    sock.ev.on('creds.update', saveCreds);

    // Handler Pesan Masuk
    sock.ev.on('messages.upsert', async ({ messages }) => {
        const m = messages[0];
        if (!m.message || m.key.fromMe) return;

        const remoteJid = m.key.remoteJid;
        const messageType = Object.keys(m.message)[0];

        // Cek apakah pesan berupa video atau membalas video dengan caption .soundio
        const isVideo = messageType === 'videoMessage';
        const isQuotedVideo = messageType === 'extendedTextMessage' && m.message.extendedTextMessage.contextInfo?.quotedMessage?.videoMessage;
        
        const body = messageType === 'conversation' ? m.message.conversation :
                     messageType === 'extendedTextMessage' ? m.message.extendedTextMessage.text :
                     messageType === 'videoMessage' ? m.message.videoMessage.caption : '';

        const command = body ? body.trim().toLowerCase() : '';

        if (command === '.soundio' && (isVideo || isQuotedVideo)) {
            try {
                await sock.sendMessage(remoteJid, { text: '⏳ Sedang memproses video menjadi stiker & sound...' }, { quoted: m });

                // Tentukan target pesan video (bisa dari pesan langsung atau dari quoted message)
                const targetMessage = isVideo ? m.message.videoMessage : m.message.extendedTextMessage.contextInfo.quotedMessage.videoMessage;
                
                // Download stream video
                const stream = await downloadContentFromMessage(targetMessage, 'video');
                let buffer = Buffer.from([]);
                for await (const chunk of stream) {
                    buffer = Buffer.concat([buffer, chunk]);
                }

                const inputVideoPath = path.join(__dirname, `input_${Date.now()}.mp4`);
                const outputAudioPath = path.join(__dirname, `output_${Date.now()}.mp3`);
                const outputStickerPath = path.join(__dirname, `sticker_${Date.now()}.webp`);

                fs.writeFileSync(inputVideoPath, buffer);

                // Proses menggunakan FFmpeg untuk mengekstrak Audio dan membuat Stiker Webp
                await new Promise((resolve, reject) => {
                    ffmpeg(inputVideoPath)
                        .output(outputAudioPath)
                        .audioCodec('libmp3lame')
                        .output(outputStickerPath)
                        .videoFilters('scale=512:512:force_original_aspect_ratio=decrease,fps=15,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000')
                        .toFormat('webp')
                        .save(outputStickerPath)
                        .on('end', resolve)
                        .on('error', reject);
                });

                // 1. Kirim Audio / Voice Note hasil ekstrak video
                if (fs.existsSync(outputAudioPath)) {
                    await sock.sendMessage(remoteJid, {
                        audio: fs.readFileSync(outputAudioPath),
                        mimetype: 'audio/mp4',
                        ptt: true // true agar menjadi format Voice Note (VN)
                    }, { quoted: m });
                }

                // 2. Kirim Stiker hasil konversi video dengan nama author/packname kustom
                if (fs.existsSync(outputStickerPath)) {
                    await sock.sendMessage(remoteJid, {
                        sticker: fs.readFileSync(outputStickerPath),
                        packname: 'Sticker Sound Viral',
                        author: 'BOT LORD MANZ'
                    });
                }

                // Bersihkan file temporary di server agar penyimpanan tidak penuh
                if (fs.existsSync(inputVideoPath)) fs.unlinkSync(inputVideoPath);
                if (fs.existsSync(outputAudioPath)) fs.unlinkSync(outputAudioPath);
                if (fs.existsSync(outputStickerPath)) fs.unlinkSync(outputStickerPath);

            } catch (error) {
                console.error('Gagal memproses video:', error);
                await sock.sendMessage(remoteJid, { text: '❌ Terjadi kesalahan saat memproses video.' }, { quoted: m });
            }
        } else if (command === '.soundio') {
            await sock.sendMessage(remoteJid, { text: '⚠️ Kirim atau balas video berdurasi pendek dengan caption `.soundio`!' }, { quoted: m });
        }
    });
}

startBot();
