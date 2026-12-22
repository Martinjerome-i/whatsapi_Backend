import { IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';

export class UpdateInstanceDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  name?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10000)
  dailyLimit?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(120)
  minDelaySec?: number;

  @IsOptional()
  @IsInt()
  @Max(300)
  @Min(1)
  maxDelaySec?: number;
}
