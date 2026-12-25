// @vitest-environment node
import { it, expect } from 'vitest';
import { makeGame, makeCandidate } from './testing/fixtures';
import { initialSelection, associate, importTags, changeImportTags } from './importDraft';

it('scopes manual removals to the current association and keeps package exclusions separate', () => {
  const c = makeCandidate({ folder_tags: { title: 'Game', tags: ['全CG'] } });
  const game = makeGame({ tags: [{ id: 'manual', name: '全CG' }] });
  const d = initialSelection(c);
  d.tag_changes = changeImportTags(d, importTags(d, c).tags, [], c);
  const linked = associate(d, game.id, game, c);
  expect(importTags(linked, c, game).tags).toEqual(game.tags);
  linked.tag_changes = changeImportTags(linked, game.tags, [], c, game);
  expect(importTags(linked, c, game).tags).toEqual([]);
  const other = { ...game, id: 'other' };
  expect(importTags(associate(linked, other.id, other, c), c, other).tags).toEqual(game.tags);
});

it('keeps typed launch arguments when confirming a new game or leaving an association', () => {
  const c = makeCandidate();
  const draft = { ...initialSelection(c), launch_arguments: '-dx11' };
  expect(associate(draft, null, undefined, c)).toMatchObject({
    new_override: true,
    launch_arguments: '-dx11',
  });
  expect(associate({ ...draft, existing_id: 'a' }, null, undefined, c).launch_arguments).toBe(
    '-dx11',
  );
});

it('undoing a new tag leaves no permanent exclusion', () => {
  const c = makeCandidate();
  const d = initialSelection(c);
  const added = [{ id: '', name: '官中' }];
  d.tag_changes = changeImportTags(d, [], added, c);
  expect(changeImportTags(d, added, [], c)).toEqual({ added: [], removed: [], removed_ids: [] });
});
