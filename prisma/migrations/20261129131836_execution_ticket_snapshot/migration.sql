-- AlterTable
ALTER TABLE "Execution" ADD COLUMN     "ticketDescription" TEXT,
ADD COLUMN     "ticketTitle" TEXT;

-- Existing executions keep the ticket's current text: the closest record there is of what they read.
UPDATE "Execution" e SET "ticketTitle" = w."title", "ticketDescription" = w."description"
FROM "WorkItem" w WHERE w."id" = e."workItemId";
