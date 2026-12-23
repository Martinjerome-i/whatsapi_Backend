-- CreateEnum
CREATE TYPE "CrmFieldType" AS ENUM ('TEXT', 'TEXTAREA', 'NUMBER', 'EMAIL', 'PHONE', 'DATE', 'DATETIME', 'DROPDOWN', 'MULTI_SELECT', 'CHECKBOX', 'URL');

-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "contactId" UUID;

-- CreateTable
CREATE TABLE "CrmFieldDefinition" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "fieldKey" VARCHAR(64) NOT NULL,
    "label" VARCHAR(120) NOT NULL,
    "fieldType" "CrmFieldType" NOT NULL,
    "isBuiltIn" BOOLEAN NOT NULL DEFAULT false,
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "isRequired" BOOLEAN NOT NULL DEFAULT false,
    "displayOrder" INTEGER NOT NULL DEFAULT 0,
    "defaultValue" JSONB,
    "options" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CrmFieldDefinition_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CrmContact" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" VARCHAR(160) NOT NULL,
    "phone" VARCHAR(32) NOT NULL,
    "email" CITEXT,
    "address" VARCHAR(500),
    "city" VARCHAR(120),
    "state" VARCHAR(120),
    "country" VARCHAR(120),
    "company" VARCHAR(160),
    "notes" TEXT,
    "source" VARCHAR(64) NOT NULL DEFAULT 'MANUAL',
    "customFields" JSONB NOT NULL DEFAULT '{}',
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CrmContact_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CrmTag" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" VARCHAR(64) NOT NULL,
    "color" VARCHAR(32),
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CrmTag_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CrmContactTag" (
    "tenantId" UUID NOT NULL,
    "contactId" UUID NOT NULL,
    "tagId" UUID NOT NULL,
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CrmContactTag_pkey" PRIMARY KEY ("contactId","tagId")
);

-- CreateIndex
CREATE INDEX "CrmFieldDefinition_tenantId_displayOrder_idx" ON "CrmFieldDefinition"("tenantId", "displayOrder");

-- CreateIndex
CREATE UNIQUE INDEX "CrmFieldDefinition_tenantId_fieldKey_key" ON "CrmFieldDefinition"("tenantId", "fieldKey");

-- CreateIndex
CREATE INDEX "CrmContact_tenantId_archivedAt_createdAt_idx" ON "CrmContact"("tenantId", "archivedAt", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "CrmContact_tenantId_name_idx" ON "CrmContact"("tenantId", "name");

-- CreateIndex
CREATE INDEX "CrmContact_tenantId_email_idx" ON "CrmContact"("tenantId", "email");

-- CreateIndex
CREATE UNIQUE INDEX "CrmContact_tenantId_id_key" ON "CrmContact"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "CrmContact_tenantId_phone_key" ON "CrmContact"("tenantId", "phone");

-- CreateIndex
CREATE INDEX "CrmTag_tenantId_archivedAt_idx" ON "CrmTag"("tenantId", "archivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "CrmTag_tenantId_id_key" ON "CrmTag"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "CrmTag_tenantId_name_key" ON "CrmTag"("tenantId", "name");

-- CreateIndex
CREATE INDEX "CrmContactTag_tenantId_tagId_idx" ON "CrmContactTag"("tenantId", "tagId");

-- CreateIndex
CREATE INDEX "Message_tenantId_contactId_idx" ON "Message"("tenantId", "contactId");

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "CrmContact"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmFieldDefinition" ADD CONSTRAINT "CrmFieldDefinition_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmContact" ADD CONSTRAINT "CrmContact_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmTag" ADD CONSTRAINT "CrmTag_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmContactTag" ADD CONSTRAINT "CrmContactTag_tenantId_contactId_fkey" FOREIGN KEY ("tenantId", "contactId") REFERENCES "CrmContact"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmContactTag" ADD CONSTRAINT "CrmContactTag_tenantId_tagId_fkey" FOREIGN KEY ("tenantId", "tagId") REFERENCES "CrmTag"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

