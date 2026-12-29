import { callPeer } from './peer';
import { reconcileLineage } from './lineage';
import { manifest, pullPage } from './source';
import { stagePage } from './staging';
import { localNodeId, syncTransaction } from './types';
import {
	validateManifest,
	validatePage,
	validateRun,
} from './wire';
import type {
	Day,
	Link,
	Manifest,
	Page,
	Progress,
	Pull,
	Run,
} from './types';

const MAX_REVISION_RESTARTS = 5;

function syncError(code: string): Error {
	return new Error(code);
}

function isSyncError(error: unknown, code: string): boolean {
	return error instanceof Error && error.message === code;
}

function assertNotAborted(signal: AbortSignal): void {
	if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
}

function isCanonicalUtc(value: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function assertRun(expected: Run, actual: Run): void {
	if (
		actual.protocolVersion !== expected.protocolVersion ||
		actual.linkId !== expected.linkId ||
		actual.runId !== expected.runId ||
		actual.cutoff !== expected.cutoff
	) {
		throw syncError('SYNC_PROTOCOL');
	}
}

function assertManifest(expected: Run, value: unknown): Manifest {
	const result = validateManifest(value);
	assertRun(expected, result);
	return result;
}

function appendDays(target: Day[], incoming: Day[], seen: Set<string>): void {
	for (const day of incoming) {
		if (seen.has(day.day)) throw syncError('SYNC_PROTOCOL');
		seen.add(day.day);
		target.push(day);
	}
}

function assertNextCursor(cursor: number, next: number | null, entries: number): void {
	if (
		next !== null &&
		(!Number.isSafeInteger(next) || next !== cursor + entries || entries === 0)
	) {
		throw syncError('SYNC_PROTOCOL');
	}
}

async function readLocalManifest(link: Link, run: Run): Promise<Manifest> {
	let cursor = 0;
	const source: Day[] = [];
	const active: Day[] = [];
	const sourceDays = new Set<string>();
	const activeDays = new Set<string>();
	for (;;) {
		const page = assertManifest(run, await manifest(link, run, cursor));
		appendDays(source, page.source, sourceDays);
		appendDays(active, page.active, activeDays);
		assertNextCursor(cursor, page.next, page.source.length + page.active.length);
		if (page.next === null) break;
		cursor = page.next;
	}
	return { ...run, source, active, next: null };
}

async function readRemoteManifest(
	link: Link,
	run: Run,
	phase: 'push' | 'pull' | 'done',
	signal: AbortSignal,
): Promise<Manifest> {
	let cursor = 0;
	const source: Day[] = [];
	const active: Day[] = [];
	const sourceDays = new Set<string>();
	const activeDays = new Set<string>();
	for (;;) {
		assertNotAborted(signal);
		const response = await callPeer(
			link,
			'manifest',
			{ ...run, cursor, phase },
			signal,
		);
		const page = assertManifest(run, response);
		appendDays(source, page.source, sourceDays);
		appendDays(active, page.active, activeDays);
		assertNextCursor(cursor, page.next, page.source.length + page.active.length);
		if (page.next === null) break;
		cursor = page.next;
	}
	return { ...run, source, active, next: null };
}

function daysNeedingTransfer(source: Day[], active: Day[]): Day[] {
	const sourceByDay = new Map(source.map((day) => [day.day, day]));
	for (const day of active) {
		if (!sourceByDay.has(day.day)) throw syncError('SYNC_CONFLICT');
	}
	const activeByDay = new Map(active.map((day) => [day.day, day]));
	return source.filter((day) => {
		const installed = activeByDay.get(day.day);
		if (!installed) return true;
		if (day.revision < installed.revision) throw syncError('SYNC_CONFLICT');
		if (day.revision === installed.revision && day.digest !== installed.digest) {
			throw syncError('SYNC_CONFLICT');
		}
		if (installed.digest === day.digest) {
			if (installed.count !== day.count) throw syncError('SYNC_PROTOCOL');
			return false;
		}
		return true;
	});
}

function assertConverged(source: Day[], active: Day[]): void {
	const sourceByDay = new Map(source.map((day) => [day.day, day]));
	for (const day of active) {
		if (!sourceByDay.has(day.day)) throw syncError('SYNC_CONFLICT');
	}
	const activeByDay = new Map(active.map((day) => [day.day, day]));
	for (const day of source) {
		const installed = activeByDay.get(day.day);
		if (!installed || installed.count !== day.count || installed.digest !== day.digest) {
			throw syncError('SYNC_REVISION');
		}
	}
}

function assertExchangeConverged(local: Manifest, remote: Manifest): void {
	assertConverged(local.source, remote.active);
	assertConverged(remote.source, local.active);
}

function assertSnapshot(expected: Day, actual: Day): void {
	if (actual.day !== expected.day) throw syncError('SYNC_PROTOCOL');
	if (actual.revision < expected.revision) throw syncError('SYNC_CONFLICT');
	if (actual.revision !== expected.revision) throw syncError('SYNC_REVISION');
	if (actual.count !== expected.count || actual.digest !== expected.digest) {
		throw syncError('SYNC_CONFLICT');
	}
}

function assertPage(
	pageValue: unknown,
	run: Run,
	day: Day,
	cursor: number,
	originNodeId: string,
	link: Link,
): Page {
	const page = validatePage(pageValue);
	assertRun(run, page);
	assertSnapshot(day, page.snapshot);
	if (
		page.originNodeId !== originNodeId ||
		page.cursor !== cursor ||
		page.events.length > 500 ||
		!Number.isSafeInteger(page.cursor + page.events.length)
	) {
		throw syncError('SYNC_PROTOCOL');
	}
	if (new TextEncoder().encode(JSON.stringify(page)).byteLength > 1024 * 1024) {
		throw syncError('SYNC_PROTOCOL');
	}
	const start = Date.parse(link.syncFrom);
	const cutoff = Date.parse(run.cutoff);
	for (const event of page.events) {
		const completedAt = Date.parse(event.completedAt);
		if (
			!Number.isFinite(completedAt) ||
			new Date(completedAt).toISOString() !== event.completedAt ||
			completedAt < start ||
			completedAt >= cutoff ||
			event.completedAt.slice(0, 10) !== day.day
		) {
			throw syncError('SYNC_PROTOCOL');
		}
	}
	if (!page.done && page.events.length === 0) throw syncError('SYNC_PROTOCOL');
	return page;
}

function assertPushAcknowledgement(value: unknown): void {
	if (!value || typeof value !== 'object' || (value as { ok?: unknown }).ok !== true) {
		throw syncError('SYNC_PROTOCOL');
	}
}

function assertEventOrder(page: Page, previousId: string | undefined): string | undefined {
	let previous = previousId;
	for (const event of page.events) {
		if (previous !== undefined && Buffer.compare(Buffer.from(previous), Buffer.from(event.id)) >= 0) {
			throw syncError('SYNC_PROTOCOL');
		}
		previous = event.id;
	}
	return previous;
}

async function pushDay(
	link: Link,
	run: Run,
	day: Day,
	originNodeId: string,
	signal: AbortSignal,
): Promise<number> {
	let cursor = 0;
	let count = 0;
	let previousId: string | undefined;
	for (;;) {
		assertNotAborted(signal);
		const request: Pull = { ...run, snapshot: day, cursor };
		const page = assertPage(await pullPage(link, request), run, day, cursor, originNodeId, link);
		previousId = assertEventOrder(page, previousId);
		assertPushAcknowledgement(await callPeer(link, 'push', page, signal));
		count += page.events.length;
		if (count > day.count) throw syncError('SYNC_REVISION');
		if (page.done) {
			if (count !== day.count) throw syncError('SYNC_REVISION');
			return count;
		}
		cursor += page.events.length;
	}
}

async function pullDay(
	link: Link,
	run: Run,
	day: Day,
	signal: AbortSignal,
): Promise<number> {
	let cursor = 0;
	let count = 0;
	let previousId: string | undefined;
	for (;;) {
		assertNotAborted(signal);
		const request: Pull = { ...run, snapshot: day, cursor };
		const page = assertPage(
			await callPeer(link, 'pull', request, signal),
			run,
			day,
			cursor,
			link.peerId,
			link,
		);
		previousId = assertEventOrder(page, previousId);
		await stagePage(link, page);
		count += page.events.length;
		if (count > day.count) throw syncError('SYNC_REVISION');
		if (page.done) {
			if (count !== day.count) throw syncError('SYNC_REVISION');
			return count;
		}
		cursor += page.events.length;
	}
}

async function pushPhase(
	link: Link,
	run: Run,
	originNodeId: string,
	signal: AbortSignal,
): Promise<number> {
	const transferred = new Map<string, number>();
	for (let attempt = 0; attempt < MAX_REVISION_RESTARTS; attempt++) {
		assertNotAborted(signal);
		try {
			const [local, remote] = await Promise.all([
				readLocalManifest(link, run),
				readRemoteManifest(link, run, 'push', signal),
			]);
			await reconcileLineage(link, local, remote, signal);
			const pending = daysNeedingTransfer(local.source, remote.active);
			for (const day of pending) transferred.set(day.day, await pushDay(link, run, day, originNodeId, signal));
			return [...transferred.values()].reduce((total, count) => total + count, 0);
		} catch (error) {
			if (!isSyncError(error, 'SYNC_REVISION')) throw error;
		}
	}
	throw syncError('SYNC_REVISION');
}

async function pullPhase(
	link: Link,
	run: Run,
	signal: AbortSignal,
): Promise<number> {
	const transferred = new Map<string, number>();
	for (let attempt = 0; attempt < MAX_REVISION_RESTARTS; attempt++) {
		assertNotAborted(signal);
		try {
			const [local, remote] = await Promise.all([
				readLocalManifest(link, run),
				readRemoteManifest(link, run, 'pull', signal),
			]);
			await reconcileLineage(link, local, remote, signal, 'pull');
			const pending = daysNeedingTransfer(remote.source, local.active);
			for (const day of pending) transferred.set(day.day, await pullDay(link, run, day, signal));
			return [...transferred.values()].reduce((total, count) => total + count, 0);
		} catch (error) {
			if (!isSyncError(error, 'SYNC_REVISION')) throw error;
		}
	}
	throw syncError('SYNC_REVISION');
}

async function confirmTransfer(link: Link, run: Run, signal: AbortSignal, pulled: number) {
	const [finalLocal, finalRemote] = await Promise.all([
		readLocalManifest(link, run),
		readRemoteManifest(link, run, 'pull', signal),
	]);
	assertExchangeConverged(finalLocal, finalRemote);
	const finalManifest = await readRemoteManifest(link, run, 'done', signal);
	assertRun(run, finalManifest);
	const afterDoneLocal = await readLocalManifest(link, run);
	assertExchangeConverged(afterDoneLocal, finalManifest);
	return pulled;
}

/** Runs the B-initiated push and pull exchange for a single persisted run. */
export async function exchange(
	link: Link,
	runValue: Run,
	progress: Progress,
	signal: AbortSignal,
): Promise<void> {
	const run = validateRun(runValue);
	if (
		link.role !== 'B' ||
		link.status !== 'active' ||
		link.linkId !== run.linkId
	) {
		throw syncError('SYNC_LINK');
	}
	const start = Date.parse(link.syncFrom);
	const cutoff = Date.parse(run.cutoff);
	if (!isCanonicalUtc(link.syncFrom) || !Number.isFinite(cutoff) || cutoff <= start) {
		throw syncError('SYNC_PROTOCOL');
	}
	assertNotAborted(signal);
	const originNodeId = await syncTransaction(link, (db) => localNodeId(db));
	if (!originNodeId || originNodeId === link.peerId) throw syncError('SYNC_ORIGIN');

	const pushed = await pushPhase(link, run, originNodeId, signal);
	await progress('push', pushed);

	const pulled = await pullPhase(link, run, signal);
	await progress('pull', await confirmTransfer(link, run, signal, pulled));
}
