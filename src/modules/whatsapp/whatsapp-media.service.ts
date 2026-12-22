import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AnyMessageContent } from '@whiskeysockets/baileys';
import { MessageType } from '@prisma/client';
import path from 'node:path';

interface AllowedMediaRule {
  messageType: MessageType;
  extensions: string[];
}

const ALLOWED_MEDIA_MIME: Record<string, AllowedMediaRule> = {
  'image/jpeg': { messageType: 'IMAGE', extensions: ['.jpg', '.jpeg'] },
  'image/png': { messageType: 'IMAGE', extensions: ['.png'] },
  'image/webp': { messageType: 'IMAGE', extensions: ['.webp'] },
  'video/mp4': { messageType: 'VIDEO', extensions: ['.mp4'] },
  'video/3gpp': { messageType: 'VIDEO', extensions: ['.3gp'] },
  'audio/mpeg': { messageType: 'AUDIO', extensions: ['.mp3'] },
  'audio/ogg': { messageType: 'AUDIO', extensions: ['.ogg'] },
  'audio/mp4': { messageType: 'AUDIO', extensions: ['.m4a'] },
  'audio/aac': { messageType: 'AUDIO', extensions: ['.aac'] },
  'application/pdf': { messageType: 'DOCUMENT', extensions: ['.pdf'] },
  'text/plain': { messageType: 'DOCUMENT', extensions: ['.txt'] },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': {
    messageType: 'DOCUMENT',
    extensions: ['.docx'],
  },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': {
    messageType: 'DOCUMENT',
    extensions: ['.xlsx'],
  },
  'application/zip': { messageType: 'DOCUMENT', extensions: ['.zip'] },
};

@Injectable()
export class WhatsAppMediaService {
  constructor(private readonly configService: ConfigService) {}

  getMaxSizeBytes(): number {
    return this.configService.get<number>('MEDIA_MAX_SIZE_BYTES', 16_777_216);
  }

  sanitizeFilename(rawName: string | undefined, fallbackExt: string): string {
    const base = path.basename((rawName || 'file').trim()).replace(/[^a-zA-Z0-9._-]/g, '_');
    const clean = base.replace(/^\.+/, '') || 'file';
    const ext = path.extname(clean).toLowerCase();
    const stem = (ext ? clean.slice(0, -ext.length) : clean).slice(0, 64) || 'file';
    const finalExt = ext || fallbackExt;
    return `${stem}${finalExt}`;
  }

  validateMediaBuffer(params: {
    buffer: Buffer;
    mimeType: string;
    fileName?: string;
  }): {
    messageType: MessageType;
    mimeType: string;
    sanitizedFilename: string;
    sizeBytes: number;
  } {
    const normalizedMime = params.mimeType.split(';')[0].trim().toLowerCase();
    const rule = ALLOWED_MEDIA_MIME[normalizedMime];
    if (!rule) {
      throw new BadRequestException(`Unsupported media MIME type: ${normalizedMime}`);
    }

    const sizeBytes = params.buffer.byteLength;
    const maxBytes = this.getMaxSizeBytes();
    if (sizeBytes <= 0 || sizeBytes > maxBytes) {
      throw new BadRequestException(
        `Media size must be between 1 byte and ${maxBytes} bytes`,
      );
    }

    const sanitizedFilename = this.sanitizeFilename(params.fileName, rule.extensions[0]);
    const ext = path.extname(sanitizedFilename).toLowerCase();
    if (!rule.extensions.includes(ext)) {
      throw new BadRequestException(
        `File extension ${ext} does not match MIME type ${normalizedMime}`,
      );
    }

    this.verifyMagicBytes(params.buffer, normalizedMime);

    return {
      messageType: rule.messageType,
      mimeType: normalizedMime,
      sanitizedFilename,
      sizeBytes,
    };
  }

  private verifyMagicBytes(buf: Buffer, mime: string): void {
    if (buf.length < 4) {
      if (mime === 'text/plain') return;
      throw new BadRequestException('Invalid or truncated media file');
    }

    if (mime === 'application/pdf' && buf.subarray(0, 4).toString('ascii') !== '%PDF') {
      throw new BadRequestException('File signature does not match application/pdf');
    }
    if (
      mime === 'image/png' &&
      !buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    ) {
      throw new BadRequestException('File signature does not match image/png');
    }
    if (
      mime === 'image/jpeg' &&
      !(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
    ) {
      throw new BadRequestException('File signature does not match image/jpeg');
    }
  }

  buildBaileysMediaPayload(params: {
    messageType: MessageType;
    buffer: Buffer;
    mimeType: string;
    fileName?: string | null;
    caption?: string | null;
  }): AnyMessageContent {
    const caption = params.caption || undefined;

    switch (params.messageType) {
      case 'IMAGE':
        return {
          image: params.buffer,
          mimetype: params.mimeType,
          caption,
        };
      case 'VIDEO':
        return {
          video: params.buffer,
          mimetype: params.mimeType,
          caption,
        };
      case 'AUDIO':
        return {
          audio: params.buffer,
          mimetype: params.mimeType,
        };
      case 'DOCUMENT':
      default:
        return {
          document: params.buffer,
          mimetype: params.mimeType,
          fileName: params.fileName || 'document',
          caption,
        };
    }
  }
}
