-- AlterTable
ALTER TABLE "Project" ADD COLUMN     "isSetup" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "monthlyTokens" INTEGER;

-- The setup pages found their project by the name "default" until now.
UPDATE "Project" SET "isSetup" = true WHERE "id" = (SELECT "id" FROM "Project" WHERE "name" = 'default' ORDER BY "createdAt" ASC LIMIT 1);
