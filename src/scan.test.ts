// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { makeCandidate } from './testing/fixtures';
import { suggestedPlayer } from './qsp';
import { canSelectScanCandidate, directoryTime, scanResults, suggestedMtoolStrategy } from './scan';
import type { ScanCandidate } from './types';

const candidate = (folder: string, modified: number | null, registered = false): ScanCandidate =>
  makeCandidate({
    install_path: 'E:\\Butter\\' + folder,
    directory_modified_ms: modified,
    suggested_title: '建议标题',
    engine: 'Unity',
    executables: [],
    registered_id: registered ? folder : null,
  });
const names = (values: ScanCandidate[]) =>
  values.map((value) => value.install_path.split('\\').pop());

describe('scan result search and sorting', () => {
  it('prioritizes unregistered games, then folder modification date, without changing the input', () => {
    const input = [
      candidate('Game 10', 30, true),
      candidate('Game 2', 20),
      candidate('Game 1', 10),
      candidate('Game 3', null),
    ];
    expect(names(scanResults(input, '', 'unregistered-first'))).toEqual([
      'Game 2',
      'Game 1',
      'Game 3',
      'Game 10',
    ]);
    expect(names(scanResults(input, '', 'registered-first'))).toEqual([
      'Game 10',
      'Game 2',
      'Game 1',
      'Game 3',
    ]);
    expect(names(input)).toEqual(['Game 10', 'Game 2', 'Game 1', 'Game 3']);
  });
  it('sorts natural folder names rather than suggested titles and supports both directions', () => {
    const input = [candidate('Game 10', 10), candidate('Game 2', 30), candidate('Game 1', 20)];
    expect(names(scanResults(input, '', 'name-asc'))).toEqual(['Game 1', 'Game 2', 'Game 10']);
    expect(names(scanResults(input, '', 'name-desc'))).toEqual(['Game 10', 'Game 2', 'Game 1']);
  });
  it('sorts folder dates globally and puts unavailable dates last in either direction', () => {
    const input = [candidate('Old', 0), candidate('No date', null), candidate('New', 100, true)];
    expect(names(scanResults(input, '', 'modified-asc'))).toEqual(['Old', 'New', 'No date']);
    expect(names(scanResults(input, '', 'modified-desc'))).toEqual(['New', 'Old', 'No date']);
    expect(directoryTime(null)).toBe('-');
    for (const ms of [0, 1700000000000, Date.UTC(2026, 9, 8, 4)]) {
      expect(directoryTime(ms)).toBe(new Date(ms).toLocaleString('zh-CN', { hour12: false }));
    }
  });
  it('normalizes Unicode/case and searches paths, engine and manually chosen file/version', () => {
    const game = candidate('游戏 ABC', 10);
    const choices = { [game.install_path]: { exe: '包装/启动.QSP', version: 'Custom 2' } };
    for (const needle of [' ａｂｃ ', 'E:\\Butter', 'unity', '启动.qsp', 'custom 2'])
      expect(scanResults([game], needle, 'name-asc', choices)).toEqual([game]);
    expect(scanResults([game], '不存在', 'name-asc', choices)).toEqual([]);
  });
});

it('uses matching Bakin BAT strategy without replacing the analyzed target and rejects conflicting evidence', () => {
  const c = candidate('Game', 0);
  c.executables = ['Game.exe', 'Other.exe'].map((relative_path) => ({
    relative_path,
    architecture: 'Unknown',
    score: 100,
    size_bytes: 0,
    modified_ms: 0,
  }));
  expect(suggestedPlayer(c)).toBeNull();
  expect(canSelectScanCandidate(c)).toBe(false);
  expect(canSelectScanCandidate(c, { exe: 'Game.exe' })).toBe(true);
  const recipe = {
    mtool_strategy: 'BAKIN' as const,
    target_exe: 'bin/Game.exe',
    loader: '',
    injector: 'loaders/BakinLauncher.exe',
    runtime: 'MTool.exe',
    observed_root: 'F:/Old',
  };
  c.bats = [{ path: 'StartWithTool.bat', status: 'supported', recipe, messages: [] }];
  expect(suggestedMtoolStrategy(c, 'BIN\\Game.exe')).toBe('BAKIN');
  expect(suggestedMtoolStrategy(c, 'Other.exe')).toBe('INJECT');
  c.bats.push({ ...c.bats[0], recipe: { ...recipe, mtool_strategy: 'INJECT' } });
  expect(suggestedMtoolStrategy(c, 'bin/Game.exe')).toBe('INJECT');
  c.engine = 'RPG Developer Bakin';
  expect(suggestedMtoolStrategy(c, 'Game.exe')).toBe('BAKIN');
});
