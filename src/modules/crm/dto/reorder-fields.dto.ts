import { IsArray, IsUUID } from 'class-validator';

export class ReorderFieldsDto {
  @IsArray()
  @IsUUID('4', { each: true })
  fieldIds!: string[];
}

