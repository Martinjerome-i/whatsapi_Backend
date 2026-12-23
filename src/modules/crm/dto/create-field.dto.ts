import { CrmFieldType } from '@prisma/client';
import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateFieldDto {
  @IsString()
  @MinLength(2)
  @MaxLength(64)
  @Matches(/^[a-z][a-z0-9_]*$/, {
    message: 'fieldKey must start with a lowercase letter and contain only a-z, 0-9, and _',
  })
  fieldKey!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(120)
  label!: string;

  @IsEnum(CrmFieldType)
  fieldType!: CrmFieldType;

  @IsOptional()
  @IsBoolean()
  isEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  isRequired?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  displayOrder?: number;

  @IsOptional()
  defaultValue?: unknown;

  @IsOptional()
  @IsArray()
  options?: Array<string | { value: string; label?: string }>;
}

