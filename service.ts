import LibroFmClient, { CredentialsError } from "@/LibroFmClient";
import { parallelDownloads, pollIntervalMs } from "@/lib/Config";
import { mapWithLimit } from "@/lib/Concurrency";
import { createJsonLog } from "@/lib/LogFormat";
import { useJsonConsole } from "@/lib/Logger";
import { metrics, startMetricsServer } from "@/lib/Metrics";

// Daemon output is one JSON object per line for the log shipper.
useJsonConsole();
const log = createJsonLog("service");

// sysexits EX_CONFIG: a configuration problem that a restart won't fix.
const EX_CONFIG = 78;

/** Logging in again with the same credentials is pointless: stop instead. */
const stopForCredentials = (error: CredentialsError): never => {
	log.error(
		`${error.message} Stopping the service: retrying with the same credentials won't help. ` +
			"Fix LIBROFM_USERNAME / LIBROFM_PASSWORD (a username saved in data/config/config.json takes precedence) and start it again."
	);
	process.exit(EX_CONFIG);
};

// Read before logging in, so a bad setting fails right away.
const pollInterval = pollIntervalMs();
const downloadsAtOnce = parallelDownloads();

startMetricsServer();

// Only the service logs in again on its own; the CLI prompts instead.
const client = new LibroFmClient({ autoRelogin: true });
try {
	await client.init();
} catch (error) {
	if (error instanceof CredentialsError) stopForCredentials(error);
	// Network trouble or Libro.fm down: a later check logs in again.
	log.error("Could not log in yet; trying again at a later check", { error });
}

const scanLibrary = async () => {
	log.info("Checking for new books...");
	// A failure is logged once, by runService, which carries the error and stack.
	const newBooks = await metrics.trackScan(() => client.getNewBooks());

	if (newBooks.length > 0) {
		log.info(`Found ${newBooks.length} new books`, {
			count: newBooks.length,
		});
		newBooks.forEach((book) => {
			log.info(`New book: ${book.title}`, { isbn: book.isbn });
		});
	} else {
		log.info("No new books found.");
	}

	return newBooks;
};

let overwrite = false;
let keepZip = false;
// The scan already holds each new book from the library; no second fetch.
const downloadBooks = async (newBooks: Audiobook[]) => {
	log.info("Downloading new books...");

	// At most `downloadsAtOnce` books at a time (a first run on a large library
	// would otherwise start them all at once); the next starts as soon as one
	// finishes.
	const books = await mapWithLimit(newBooks, downloadsAtOnce, async (book) => {
		const { isbn } = book;
		log.info(`Downloading: ${book.title}`, { isbn });
		try {
			const filepath = await client.downloadBook(book, overwrite, keepZip);
			if (filepath) {
				log.info(`Downloaded ${book.title}`, { isbn });
				metrics.recordDownload();
				return book;
			} else {
				log.info("No new books downloaded", { isbn });
			}
		} catch (error) {
			metrics.recordDownloadError();
			log.error("Download failed", { error, isbn });
		}
	});
	const count = books.filter((book) => book).length;

	log.info(`Downloaded ${count} new books.`, { count });
};

let isRunning = false;
const runService = async () => {
	// A check still running (a long download) skips the ones that come due.
	if (isRunning) return;

	isRunning = true;

	try {
		const newBooks = await scanLibrary();
		if (newBooks.length > 0) {
			try {
				await downloadBooks(newBooks);
			} catch (error) {
				metrics.recordDownloadError();
				throw error;
			}
		}
	} catch (error) {
		if (error instanceof CredentialsError) stopForCredentials(error);
		log.error("Sync run failed", { error });
	} finally {
		isRunning = false;
	}
};

log.info(
	`Checking for new books every ${pollInterval / 60_000} minutes, downloading up to ${downloadsAtOnce} at a time.`
);
runService();
setInterval(runService, pollInterval);

process.on("SIGINT", () => {
	log.info("Exiting...");
	process.exit(0);
});

process.on("unhandledRejection", (error) => {
	log.error("An unhandled rejection occurred", { error });
	process.exit(1);
});
