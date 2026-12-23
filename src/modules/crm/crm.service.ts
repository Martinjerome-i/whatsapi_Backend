import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service.js';
import { RequestMeta } from '../auth/auth.service.js';
import { validateContactFields, validateFieldValue } from './crm-field-validator.js';
import { BUILT_IN_FIELD_KEYS, BUILT_IN_FIELD_SEEDS, normalizePhoneNumber } from './crm.constants.js';
import { CreateContactDto } from './dto/create-contact.dto.js';
import { CreateFieldDto } from './dto/create-field.dto.js';
import { CreateTagDto } from './dto/create-tag.dto.js';
import { ReorderFieldsDto } from './dto/reorder-fields.dto.js';
import { UpdateContactDto } from './dto/update-contact.dto.js';
import { UpdateFieldDto } from './dto/update-field.dto.js';
import { UpdateTagDto } from './dto/update-tag.dto.js';

function normalizeOptions(
  raw: Array<string | { value: string; label?: string }> | undefined,
): Array<{ value: string; label: string }> | undefined {
  if (!raw) return undefined;
  const seen = new Set<string>();
  const out: Array<{ value: string; label: string }> = [];
  for (const item of raw) {
    const value = typeof item === 'string' ? item.trim() : String(item.value ?? '').trim();
    const label =
      typeof item === 'string' ? item.trim() : String(item.label ?? item.value ?? '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push({ value, label: label || value });
  }
  return out;
}

function formatContact<
  T extends {
    tags: Array<{ tag: { id: string; name: string; color: string | null; archivedAt: Date | null } }>;
  },
>(contact: T) {
  return {
    ...contact,
    tags: contact.tags.map((ct) => ct.tag),
  };
}

@Injectable()
export class CrmService {
  constructor(private readonly prisma: PrismaService) {}

  async ensureBuiltInFields(tenantId: string) {
    const count = await this.prisma.crmFieldDefinition.count({ where: { tenantId } });
    if (count === 0) {
      await this.prisma.crmFieldDefinition.createMany({
        data: BUILT_IN_FIELD_SEEDS.map((f) => ({ ...f, tenantId })),
        skipDuplicates: true,
      });
    }
  }

  async listFields(tenantId: string) {
    await this.ensureBuiltInFields(tenantId);
    const fields = await this.prisma.crmFieldDefinition.findMany({
      where: { tenantId },
      orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
    });
    return { fields };
  }

  async createField(
    tenantId: string,
    actorUserId: string,
    dto: CreateFieldDto,
    meta: RequestMeta,
  ) {
    await this.ensureBuiltInFields(tenantId);

    const fieldKey = dto.fieldKey.trim().toLowerCase();
    if (BUILT_IN_FIELD_KEYS.has(fieldKey)) {
      throw new ConflictException(`Field key "${fieldKey}" is reserved for a built-in field`);
    }

    const options = normalizeOptions(dto.options);
    if ((dto.fieldType === 'DROPDOWN' || dto.fieldType === 'MULTI_SELECT') && (!options || options.length === 0)) {
      throw new BadRequestException(`${dto.fieldType} fields require at least one option`);
    }

    const validatedDefault =
      dto.defaultValue !== undefined && dto.defaultValue !== null
        ? validateFieldValue(dto.fieldType, dto.label, dto.defaultValue, options)
        : null;

    const maxOrder = await this.prisma.crmFieldDefinition.aggregate({
      where: { tenantId },
      _max: { displayOrder: true },
    });

    try {
      const field = await this.prisma.$transaction(async (tx) => {
        const created = await tx.crmFieldDefinition.create({
          data: {
            tenantId,
            fieldKey,
            label: dto.label.trim(),
            fieldType: dto.fieldType,
            isBuiltIn: false,
            isEnabled: dto.isEnabled ?? true,
            isRequired: dto.isRequired ?? false,
            displayOrder: dto.displayOrder ?? (maxOrder._max.displayOrder ?? 0) + 1,
            defaultValue: validatedDefault === null ? Prisma.JsonNull : (validatedDefault as Prisma.InputJsonValue),
            options: options ? (options as Prisma.InputJsonValue) : Prisma.JsonNull,
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorUserId,
            actorType: 'USER',
            action: 'crm.field_created',
            entityType: 'CrmFieldDefinition',
            entityId: created.id,
            ipAddress: meta.ipAddress?.slice(0, 45),
            metadata: { fieldKey: created.fieldKey, fieldType: created.fieldType },
          },
        });

        return created;
      });

      return { field };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException(`Field key "${fieldKey}" already exists in this workspace`);
      }
      throw err;
    }
  }

  async updateField(
    tenantId: string,
    fieldId: string,
    actorUserId: string,
    dto: UpdateFieldDto,
    meta: RequestMeta,
  ) {
    const existing = await this.prisma.crmFieldDefinition.findFirst({
      where: { id: fieldId, tenantId },
    });
    if (!existing) {
      throw new NotFoundException('CRM field definition not found');
    }

    const nextOptions = dto.options !== undefined ? normalizeOptions(dto.options) : existing.options;
    if (
      (existing.fieldType === 'DROPDOWN' || existing.fieldType === 'MULTI_SELECT') &&
      dto.options !== undefined &&
      (!Array.isArray(nextOptions) || nextOptions.length === 0)
    ) {
      throw new BadRequestException(`${existing.fieldType} fields require at least one option`);
    }

    const nextLabel = dto.label !== undefined ? dto.label.trim() : existing.label;
    let nextDefault: Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput | undefined;
    if (dto.defaultValue !== undefined) {
      if (dto.defaultValue === null || dto.defaultValue === '') {
        nextDefault = Prisma.JsonNull;
      } else {
        const validated = validateFieldValue(
          existing.fieldType,
          nextLabel,
          dto.defaultValue,
          nextOptions,
        );
        nextDefault = validated === null ? Prisma.JsonNull : (validated as Prisma.InputJsonValue);
      }
    }

    const field = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.crmFieldDefinition.update({
        where: { id: fieldId },
        data: {
          ...(dto.label !== undefined ? { label: nextLabel } : {}),
          ...(dto.isEnabled !== undefined ? { isEnabled: dto.isEnabled } : {}),
          ...(dto.isRequired !== undefined ? { isRequired: dto.isRequired } : {}),
          ...(dto.displayOrder !== undefined ? { displayOrder: dto.displayOrder } : {}),
          ...(nextDefault !== undefined ? { defaultValue: nextDefault } : {}),
          ...(dto.options !== undefined
            ? { options: nextOptions ? (nextOptions as Prisma.InputJsonValue) : Prisma.JsonNull }
            : {}),
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: 'crm.field_updated',
          entityType: 'CrmFieldDefinition',
          entityId: updated.id,
          ipAddress: meta.ipAddress?.slice(0, 45),
          metadata: { fieldKey: updated.fieldKey, isEnabled: updated.isEnabled },
        },
      });

      return updated;
    });

    return { field };
  }

  async reorderFields(
    tenantId: string,
    actorUserId: string,
    dto: ReorderFieldsDto,
    meta: RequestMeta,
  ) {
    const owned = await this.prisma.crmFieldDefinition.findMany({
      where: { tenantId, id: { in: dto.fieldIds } },
      select: { id: true },
    });
    if (owned.length !== dto.fieldIds.length) {
      throw new BadRequestException('One or more fieldIds do not belong to this workspace');
    }

    await this.prisma.$transaction(async (tx) => {
      for (let i = 0; i < dto.fieldIds.length; i++) {
        await tx.crmFieldDefinition.update({
          where: { id: dto.fieldIds[i] },
          data: { displayOrder: i + 1 },
        });
      }
      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: 'crm.fields_reordered',
          entityType: 'CrmFieldDefinition',
          ipAddress: meta.ipAddress?.slice(0, 45),
          metadata: { count: dto.fieldIds.length },
        },
      });
    });

    return this.listFields(tenantId);
  }

  async deleteField(
    tenantId: string,
    fieldId: string,
    actorUserId: string,
    meta: RequestMeta,
  ) {
    const existing = await this.prisma.crmFieldDefinition.findFirst({
      where: { id: fieldId, tenantId },
    });
    if (!existing) {
      throw new NotFoundException('CRM field definition not found');
    }
    if (existing.isBuiltIn) {
      throw new BadRequestException('Built-in fields cannot be deleted; disable them instead');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.crmFieldDefinition.delete({ where: { id: fieldId } });
      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: 'crm.field_deleted',
          entityType: 'CrmFieldDefinition',
          entityId: fieldId,
          ipAddress: meta.ipAddress?.slice(0, 45),
          metadata: { fieldKey: existing.fieldKey },
        },
      });
    });

    return { deleted: true, id: fieldId };
  }

  async listTags(tenantId: string, includeArchived = false) {
    const tags = await this.prisma.crmTag.findMany({
      where: {
        tenantId,
        ...(includeArchived ? {} : { archivedAt: null }),
      },
      orderBy: [{ name: 'asc' }],
    });
    return { tags };
  }

  async createTag(
    tenantId: string,
    actorUserId: string,
    dto: CreateTagDto,
    meta: RequestMeta,
  ) {
    const name = dto.name.trim();
    try {
      const tag = await this.prisma.$transaction(async (tx) => {
        const created = await tx.crmTag.create({
          data: {
            tenantId,
            name,
            color: dto.color?.trim() || null,
          },
        });
        await tx.auditLog.create({
          data: {
            tenantId,
            actorUserId,
            actorType: 'USER',
            action: 'crm.tag_created',
            entityType: 'CrmTag',
            entityId: created.id,
            ipAddress: meta.ipAddress?.slice(0, 45),
            metadata: { name: created.name },
          },
        });
        return created;
      });
      return { tag };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException(`Tag "${name}" already exists in this workspace`);
      }
      throw err;
    }
  }

  async updateTag(
    tenantId: string,
    tagId: string,
    actorUserId: string,
    dto: UpdateTagDto,
    meta: RequestMeta,
  ) {
    const existing = await this.prisma.crmTag.findFirst({
      where: { id: tagId, tenantId },
    });
    if (!existing) {
      throw new NotFoundException('Tag not found');
    }

    try {
      const tag = await this.prisma.$transaction(async (tx) => {
        const updated = await tx.crmTag.update({
          where: { id: tagId },
          data: {
            ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
            ...(dto.color !== undefined ? { color: dto.color ? dto.color.trim() : null } : {}),
          },
        });
        await tx.auditLog.create({
          data: {
            tenantId,
            actorUserId,
            actorType: 'USER',
            action: 'crm.tag_updated',
            entityType: 'CrmTag',
            entityId: updated.id,
            ipAddress: meta.ipAddress?.slice(0, 45),
            metadata: { name: updated.name },
          },
        });
        return updated;
      });
      return { tag };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException('A tag with that name already exists in this workspace');
      }
      throw err;
    }
  }

  async setTagArchived(
    tenantId: string,
    tagId: string,
    actorUserId: string,
    archived: boolean,
    meta: RequestMeta,
  ) {
    const existing = await this.prisma.crmTag.findFirst({
      where: { id: tagId, tenantId },
    });
    if (!existing) {
      throw new NotFoundException('Tag not found');
    }

    const tag = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.crmTag.update({
        where: { id: tagId },
        data: { archivedAt: archived ? new Date() : null },
      });
      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: archived ? 'crm.tag_archived' : 'crm.tag_unarchived',
          entityType: 'CrmTag',
          entityId: updated.id,
          ipAddress: meta.ipAddress?.slice(0, 45),
        },
      });
      return updated;
    });

    return { tag };
  }

  async listContacts(
    tenantId: string,
    query: {
      search?: string;
      tagId?: string;
      archived?: boolean;
      sortBy?: 'createdAt' | 'updatedAt' | 'name';
      sortOrder?: 'asc' | 'desc';
      page?: number;
      limit?: number;
    },
  ) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));
    const sortBy = query.sortBy ?? 'createdAt';
    const sortOrder = query.sortOrder ?? 'desc';

    const where: Prisma.CrmContactWhereInput = {
      tenantId,
      archivedAt: query.archived ? { not: null } : null,
    };

    if (query.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { name: { contains: s, mode: 'insensitive' } },
        { phone: { contains: s } },
        { email: { contains: s, mode: 'insensitive' } },
        { company: { contains: s, mode: 'insensitive' } },
      ];
    }

    if (query.tagId) {
      where.tags = { some: { tagId: query.tagId, tenantId } };
    }

    const [total, rows] = await Promise.all([
      this.prisma.crmContact.count({ where }),
      this.prisma.crmContact.findMany({
        where,
        orderBy: { [sortBy]: sortOrder },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          tags: {
            include: {
              tag: {
                select: { id: true, name: true, color: true, archivedAt: true },
              },
            },
          },
        },
      }),
    ]);

    return {
      contacts: rows.map(formatContact),
      total,
      page,
      limit,
    };
  }

  async getContact(tenantId: string, contactId: string) {
    const contact = await this.prisma.crmContact.findFirst({
      where: { id: contactId, tenantId },
      include: {
        tags: {
          include: {
            tag: {
              select: { id: true, name: true, color: true, archivedAt: true },
            },
          },
        },
        _count: { select: { messages: true } },
      },
    });
    if (!contact) {
      throw new NotFoundException('Contact not found');
    }
    return { contact: formatContact(contact) };
  }

  async createContact(
    tenantId: string,
    actorUserId: string,
    dto: CreateContactDto,
    meta: RequestMeta,
  ) {
    await this.ensureBuiltInFields(tenantId);
    const definitions = await this.prisma.crmFieldDefinition.findMany({
      where: { tenantId },
      orderBy: [{ displayOrder: 'asc' }],
    });

    const normalizedPhone = normalizePhoneNumber(dto.phone);
    const standardValues: Record<string, unknown> = {
      name: dto.name.trim(),
      phone: normalizedPhone,
      email: dto.email?.trim().toLowerCase() ?? null,
      address: dto.address?.trim() ?? null,
      city: dto.city?.trim() ?? null,
      state: dto.state?.trim() ?? null,
      country: dto.country?.trim() ?? null,
      company: dto.company?.trim() ?? null,
      notes: dto.notes?.trim() ?? null,
    };

    const customFields = validateContactFields(
      definitions,
      standardValues,
      dto.customFields,
      {},
      true,
    );

    const uniqueTagIds = Array.from(new Set(dto.tagIds ?? []));
    if (uniqueTagIds.length > 0) {
      const validTags = await this.prisma.crmTag.findMany({
        where: { tenantId, id: { in: uniqueTagIds }, archivedAt: null },
        select: { id: true },
      });
      if (validTags.length !== uniqueTagIds.length) {
        throw new BadRequestException('One or more tags are invalid or do not belong to this workspace');
      }
    }

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const contact = await tx.crmContact.create({
          data: {
            tenantId,
            name: standardValues.name as string,
            phone: normalizedPhone,
            email: (standardValues.email as string | null) ?? null,
            address: (standardValues.address as string | null) ?? null,
            city: (standardValues.city as string | null) ?? null,
            state: (standardValues.state as string | null) ?? null,
            country: (standardValues.country as string | null) ?? null,
            company: (standardValues.company as string | null) ?? null,
            notes: (standardValues.notes as string | null) ?? null,
            source: dto.source?.trim() || 'MANUAL',
            customFields: customFields as Prisma.InputJsonValue,
            ...(uniqueTagIds.length > 0
              ? {
                  tags: {
                    create: uniqueTagIds.map((tagId) => ({ tagId })),
                  },
                }
              : {}),
          },
          include: {
            tags: {
              include: {
                tag: { select: { id: true, name: true, color: true, archivedAt: true } },
              },
            },
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorUserId,
            actorType: 'USER',
            action: 'crm.contact_created',
            entityType: 'CrmContact',
            entityId: contact.id,
            ipAddress: meta.ipAddress?.slice(0, 45),
            metadata: { source: contact.source },
          },
        });

        return contact;
      });

      return { contact: formatContact(created) };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException('A contact with this phone number already exists in this workspace');
      }
      throw err;
    }
  }

  async updateContact(
    tenantId: string,
    contactId: string,
    actorUserId: string,
    dto: UpdateContactDto,
    meta: RequestMeta,
  ) {
    const existing = await this.prisma.crmContact.findFirst({
      where: { id: contactId, tenantId },
    });
    if (!existing) {
      throw new NotFoundException('Contact not found');
    }

    await this.ensureBuiltInFields(tenantId);
    const definitions = await this.prisma.crmFieldDefinition.findMany({
      where: { tenantId },
      orderBy: [{ displayOrder: 'asc' }],
    });

    const normalizedPhone =
      dto.phone !== undefined ? normalizePhoneNumber(dto.phone) : existing.phone;

    const standardValues: Record<string, unknown> = {
      name: dto.name !== undefined ? dto.name.trim() : existing.name,
      phone: normalizedPhone,
      email: dto.email !== undefined ? (dto.email ? dto.email.trim().toLowerCase() : null) : existing.email,
      address: dto.address !== undefined ? (dto.address ? dto.address.trim() : null) : existing.address,
      city: dto.city !== undefined ? (dto.city ? dto.city.trim() : null) : existing.city,
      state: dto.state !== undefined ? (dto.state ? dto.state.trim() : null) : existing.state,
      country: dto.country !== undefined ? (dto.country ? dto.country.trim() : null) : existing.country,
      company: dto.company !== undefined ? (dto.company ? dto.company.trim() : null) : existing.company,
      notes: dto.notes !== undefined ? (dto.notes ? dto.notes.trim() : null) : existing.notes,
    };

    const existingCustom =
      existing.customFields && typeof existing.customFields === 'object' && !Array.isArray(existing.customFields)
        ? (existing.customFields as Record<string, unknown>)
        : {};

    const mergedCustom = validateContactFields(
      definitions,
      standardValues,
      dto.customFields,
      existingCustom,
      false,
    );

    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        const contact = await tx.crmContact.update({
          where: { id: contactId },
          data: {
            name: standardValues.name as string,
            phone: normalizedPhone,
            email: (standardValues.email as string | null) ?? null,
            address: (standardValues.address as string | null) ?? null,
            city: (standardValues.city as string | null) ?? null,
            state: (standardValues.state as string | null) ?? null,
            country: (standardValues.country as string | null) ?? null,
            company: (standardValues.company as string | null) ?? null,
            notes: (standardValues.notes as string | null) ?? null,
            customFields: mergedCustom as Prisma.InputJsonValue,
          },
          include: {
            tags: {
              include: {
                tag: { select: { id: true, name: true, color: true, archivedAt: true } },
              },
            },
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorUserId,
            actorType: 'USER',
            action: 'crm.contact_updated',
            entityType: 'CrmContact',
            entityId: contact.id,
            ipAddress: meta.ipAddress?.slice(0, 45),
          },
        });

        return contact;
      });

      return { contact: formatContact(updated) };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException('A contact with this phone number already exists in this workspace');
      }
      throw err;
    }
  }

  async setContactArchived(
    tenantId: string,
    contactId: string,
    actorUserId: string,
    archived: boolean,
    meta: RequestMeta,
  ) {
    const existing = await this.prisma.crmContact.findFirst({
      where: { id: contactId, tenantId },
    });
    if (!existing) {
      throw new NotFoundException('Contact not found');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const contact = await tx.crmContact.update({
        where: { id: contactId },
        data: { archivedAt: archived ? new Date() : null },
        include: {
          tags: {
            include: {
              tag: { select: { id: true, name: true, color: true, archivedAt: true } },
            },
          },
        },
      });
      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: archived ? 'crm.contact_archived' : 'crm.contact_unarchived',
          entityType: 'CrmContact',
          entityId: contact.id,
          ipAddress: meta.ipAddress?.slice(0, 45),
        },
      });
      return contact;
    });

    return { contact: formatContact(updated) };
  }

  async assignTags(
    tenantId: string,
    contactId: string,
    actorUserId: string,
    tagIds: string[],
    meta: RequestMeta,
  ) {
    const contact = await this.prisma.crmContact.findFirst({
      where: { id: contactId, tenantId },
      select: { id: true },
    });
    if (!contact) {
      throw new NotFoundException('Contact not found');
    }

    const uniqueTagIds = Array.from(new Set(tagIds));
    if (uniqueTagIds.length > 0) {
      const validTags = await this.prisma.crmTag.findMany({
        where: { tenantId, id: { in: uniqueTagIds }, archivedAt: null },
        select: { id: true },
      });
      if (validTags.length !== uniqueTagIds.length) {
        throw new BadRequestException('One or more tags are invalid or do not belong to this workspace');
      }

      await this.prisma.$transaction(async (tx) => {
        await tx.crmContactTag.createMany({
          data: uniqueTagIds.map((tagId) => ({ tenantId, contactId, tagId })),
          skipDuplicates: true,
        });
        await tx.auditLog.create({
          data: {
            tenantId,
            actorUserId,
            actorType: 'USER',
            action: 'crm.contact_tags_assigned',
            entityType: 'CrmContact',
            entityId: contactId,
            ipAddress: meta.ipAddress?.slice(0, 45),
            metadata: { tagIds: uniqueTagIds },
          },
        });
      });
    }

    return this.getContact(tenantId, contactId);
  }

  async removeTag(
    tenantId: string,
    contactId: string,
    tagId: string,
    actorUserId: string,
    meta: RequestMeta,
  ) {
    const contact = await this.prisma.crmContact.findFirst({
      where: { id: contactId, tenantId },
      select: { id: true },
    });
    if (!contact) {
      throw new NotFoundException('Contact not found');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.crmContactTag.deleteMany({
        where: { tenantId, contactId, tagId },
      });
      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: 'crm.contact_tag_removed',
          entityType: 'CrmContact',
          entityId: contactId,
          ipAddress: meta.ipAddress?.slice(0, 45),
          metadata: { tagId },
        },
      });
    });

    return this.getContact(tenantId, contactId);
  }
}

