CREATE TABLE `data_deletion_requests` (
	`id` int AUTO_INCREMENT NOT NULL,
	`signerId` int NOT NULL,
	`requestedAt` timestamp NOT NULL DEFAULT (now()),
	`completedAt` timestamp,
	`attempts` int NOT NULL DEFAULT 0,
	`lastAttemptAt` timestamp,
	`lastError` varchar(512),
	`objectsDeleted` int NOT NULL DEFAULT 0,
	`objectsRemaining` int NOT NULL DEFAULT 0,
	`rowsDeleted` int NOT NULL DEFAULT 0,
	CONSTRAINT `data_deletion_requests_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `data_deletion_signer_idx` ON `data_deletion_requests` (`signerId`);