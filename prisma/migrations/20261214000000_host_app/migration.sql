-- CreateTable
CREATE TABLE "HostApp" (
    "provider" TEXT NOT NULL,
    "encryptedConfig" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HostApp_pkey" PRIMARY KEY ("provider")
);

