import { IsEmail, IsIn, MaxLength } from 'class-validator';

export class AddMemberDto {
  @IsEmail()
  @MaxLength(255)
  email!: string;

  @IsIn(['ADMIN', 'MEMBER'])
  role!: 'ADMIN' | 'MEMBER';
}
