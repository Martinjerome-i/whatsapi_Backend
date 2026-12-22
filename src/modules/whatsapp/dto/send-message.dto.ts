import { IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class SendMessageDto {
  @IsString()
  @Matches(/^(\+?[1-9]\d{6,14}|[1-9]\d{6,14}@s\.whatsapp\.net|[0-9-]+@g\.us)$/, {
    message: 'to must be a valid E.164 phone number or WhatsApp JID',
  })
  to!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(4096)
  body!: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  idempotencyKey?: string;
}
