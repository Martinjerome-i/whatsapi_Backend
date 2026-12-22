import { IsOptional, IsString, Matches } from 'class-validator';

export class ConnectInstanceDto {
  @IsOptional()
  @IsString()
  @Matches(/^\+?[1-9]\d{6,14}$/, {
    message: 'phoneNumber must be a valid E.164 phone number (7-15 digits)',
  })
  phoneNumber?: string;
}
