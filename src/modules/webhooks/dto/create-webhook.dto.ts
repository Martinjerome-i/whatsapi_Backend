import { WebhookEvent } from '@prisma/client';
import {
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

export class CreateWebhookDto {
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  name!: string;

  @IsString()
  @MaxLength(500)
  url!: string;

  @IsOptional()
  @IsUUID()
  instanceId?: string;

  @IsArray()
  @ArrayNotEmpty()
  @IsEnum(WebhookEvent, { each: true })
  events!: WebhookEvent[];

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
