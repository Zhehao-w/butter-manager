// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { mergeLibrary, mergeDetailDraft, mergeScanGame } from './gameSync';
import { makeGame } from './testing/fixtures';

describe('scan and detail reconciliation', () => {
  const before = makeGame();
  const detected = makeGame({
    engine: 'RPG Developer Bakin',
    launch_type: 'MTOOL',
    mtool_strategy: 'BAKIN',
    mtool_target_exe: 'Game.exe',
    save_paths: ['<GAME>/Save'],
  });

  it('fills untouched defaults while preserving unsaved metadata and parameter edits', () => {
    const draft = { ...before, display_title: 'My draft', launch_arguments: '-dx11' };
    const next = mergeDetailDraft(draft, before, detected);
    expect(next.display_title).toBe('My draft');
    expect(next.engine).toBe('RPG Developer Bakin');
    expect(next.launch_arguments).toBe('-dx11');
    expect(next.launch_type).toBe('DIRECT');
    expect(mergeDetailDraft(before, before, detected)).toMatchObject(detected);
  });

  it('keeps later saved metadata and organization while accepting detected defaults', () => {
    const current = makeGame({
      display_title: 'Saved later',
      favorite: true,
      play_status: 'COMPLETED',
      tags: [{ id: 'tag', name: 'My tag' }],
      aliases: ['Manual alias'],
    });
    const next = mergeScanGame(current, before, detected);
    expect(next).toMatchObject({
      display_title: current.display_title,
      favorite: true,
      play_status: 'COMPLETED',
      tags: current.tags,
      aliases: current.aliases,
      engine: detected.engine,
      launch_type: 'MTOOL',
    });
  });

  it('keeps a manually changed launch configuration as one unit', () => {
    const current = makeGame({ main_executable: 'Manual.exe' });
    const next = mergeScanGame(current, before, detected);
    expect(next.main_executable).toBe('Manual.exe');
    expect(next.launch_type).toBe('DIRECT');
    expect(next.mtool_target_exe).toBeNull();
    expect(next.engine).toBe(detected.engine);
  });

  it('does not apply a result to a relocated or newly registered record', () => {
    const relocated = makeGame({ install_path: 'E:/New/Game' });
    expect(mergeScanGame(relocated, before, detected)).toBe(relocated);
    expect(mergeScanGame(before, undefined, detected)).toBe(before);
  });
});

it('merges an imported EXE without restoring removed games or overwriting a later edit', () => {
  const old = makeGame();
  const removed = makeGame({ id: 'removed' });
  const added = makeGame({ id: 'added' });
  const current = { ...old, display_title: 'New name', favorite: true };
  const incoming = { ...old, main_executable: 'new.exe' };
  expect(
    mergeLibrary(
      [current, added],
      new Map([
        [old.id, old],
        [removed.id, removed],
      ]),
      [incoming, removed],
    ),
  ).toEqual([{ ...current, main_executable: 'new.exe' }, added]);
});

it('keeps concurrent scan additions and renames without reviving removed tags', () => {
  const a = { id: 'a', name: '剧情' },
    b = { id: 'b', name: '手动' },
    c = { id: 'c', name: '全CG' },
    fresh = { id: '', name: '新标签' };
  const before = makeGame({ tags: [a, b] });
  const renamed = { ...b, name: '已更名' };
  const incoming = makeGame({ tags: [a, renamed, c], auto_tag_ids: ['c'] });
  expect(mergeDetailDraft({ ...before, tags: [b, fresh] }, before, incoming).tags).toEqual([
    renamed,
    c,
    fresh,
  ]);
});
