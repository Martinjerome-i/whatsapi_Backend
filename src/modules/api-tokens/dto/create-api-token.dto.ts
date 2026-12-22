import {
  ArrayNotEmpty,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export const ALLOWED_API_TOKEN_SCOPES = [
  'messages:send',
  'messages:read',
  'instances:read',
] as const;

export type ApiTokenScope = (typeof ALLOWED_API_TOKEN_SCOPES)[number];

export class CreateApiTokenDto {
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  name!: string;

  @IsOptional()
  @IsUUID()
  instanceId?: string;

  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @IsIn(ALLOWED_API_TOKEN_SCOPES, { each: true })
  scopes?: ApiTokenScope[];

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  expiresInDays?: number;
}
