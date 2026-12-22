import { IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class SendMediaMessageDto {
  @IsString()
  @Matches(/^(\+?[1-9]\d{6,14}|[1-9]\d{6,14}@s\.whatsapp\.net|[0-9-]+@g\.us)$/, {
    message: 'to must be a valid E.164 phone number or WhatsApp JID',
  })
  to!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(128)
  mimeType!: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  fileName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4096)
  caption?: string;

  @IsOptional()
  @IsString()
  fileBase64?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  mediaKey?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  idempotencyKey?: string;
}
