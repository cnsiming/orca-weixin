import type { BigIntStats } from 'node:fs'
import type { HistoryAttachment, HistoryEntry } from '../src/protocol'

export function appendHistory(stateDir: string, entry: Omit<HistoryEntry, 'id'>): Promise<boolean>
export function historyDay(timestamp: number): string
export function historyError(error: unknown): string
export function parseHistoryLine(line: string): unknown
export function fileIdentity(stat: BigIntStats): NonNullable<HistoryAttachment['identity']>
export function attachmentFileMetadata(filePath: string): Promise<Pick<HistoryAttachment, 'size' | 'identity'>>
