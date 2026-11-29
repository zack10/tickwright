-- Existing tickets count as just seen: each waits one settle time once, which starts nothing twice.
-- AlterTable
ALTER TABLE "WorkItem" ADD COLUMN     "revisionSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
