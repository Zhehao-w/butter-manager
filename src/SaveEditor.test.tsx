import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compareSaves } from './saveDifferences';
import { SaveEditor } from './SaveEditor';
import { WindowCloseGuards } from './windowClose';
import type { ContextType } from 'react';
import { api } from './api';
import type { Game } from './types';
import type { SaveDocument, SaveField } from './saveEditorTypes';

vi.mock('./api', () => ({
  api: {
    listEditableSaves: vi.fn(),
    readEditableSave: vi.fn(),
    applySaveEdits: vi.fn(),
    chooseExternalRenpySave: vi.fn(),
    resignRenpySave: vi.fn(),
    releaseExternalSaves: vi.fn(),
  },
}));
const game = { id: 'game', display_title: '游戏', play_status: 'PLAYING' } as Game;
const field = (
  id: string,
  value: SaveField['value'],
  kind: SaveField['kind'],
  category = 'variables',
): SaveField => ({
  id,
  name: id,
  path: `/path/${id}`,
  value,
  kind,
  category,
  editable: true,
  reason: null,
  description: null,
});
function doc(id = 'one'): SaveDocument {
  return {
    slot: { id, name: `${id}.rpgsave`, format: 'MV', modified: 1000 },
    revision: 'revision-1',
    fields: [
      field('金钱', 5, 'number'),
      field('姓名', '勇者', 'string'),
      field('旗标', false, 'boolean', 'switches'),
      { ...field('复杂对象', null, 'readonly'), editable: false, reason: '复杂对象只读' },
    ],
    metadata: ['章节 1'],
    screenshot: null,
    warnings: [],
  };
}
function renpyDoc(
  id = 'one',
  status: NonNullable<SaveDocument['signature']>['status'] = 'foreign',
): SaveDocument {
  const document = doc(id);
  document.slot.format = 'RenPy';
  document.signature = { status, can_resign: true, reason: null };
  return document;
}
async function confirmSource() {
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: '确认外部存档来源可信' })).getByRole(
      'button',
      { name: '来源可信，继续' },
    ),
  );
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.releaseExternalSaves).mockResolvedValue();
  vi.mocked(api.listEditableSaves).mockResolvedValue({
    detected_locations: [],
    slots: [doc().slot, doc('two').slot],
    warnings: [],
  });
  vi.mocked(api.readEditableSave).mockImplementation(async (_game, id) => doc(id));
  vi.mocked(api.applySaveEdits).mockResolvedValue({
    ...doc(),
    revision: 'revision-2',
    fields: [field('金钱', 25, 'number'), field('姓名', 'new', 'string')],
  });
});
afterEach(() => vi.restoreAllMocks());
describe('Save Editor Lite', () => {
  it('reports detected locations even when a slot cannot be decoded', async () => {
    const onDetectedLocations = vi.fn();
    vi.mocked(api.listEditableSaves).mockResolvedValue({
      slots: [doc().slot],
      warnings: [],
      detected_locations: ['<GAME>/save'],
    });
    vi.mocked(api.readEditableSave).mockRejectedValue(new Error('存档暂时无法读取'));
    render(<SaveEditor game={game} onClose={vi.fn()} onDetectedLocations={onDetectedLocations} />);
    await screen.findByText('Error: 存档暂时无法读取');
    expect(onDetectedLocations).toHaveBeenCalledWith(['<GAME>/save']);
    expect(api.applySaveEdits).not.toHaveBeenCalled();
  });
  it('unlocks ES3 with a session password, retries errors and saves only the chosen slot', async () => {
    const locked = { ...doc(), fields: [], password_required: true };
    locked.slot.format = 'ES3';
    const unlocked = { ...locked, password_required: false, fields: [field('金钱', 5, 'number')] };
    vi.mocked(api.listEditableSaves).mockResolvedValue({
      detected_locations: [],
      slots: [locked.slot, doc('two').slot],
      warnings: [],
    });
    vi.mocked(api.readEditableSave).mockImplementation(async (_game, id, password) => {
      if (id === 'two') return doc('two');
      if (password === undefined) return locked;
      if (password !== 'synthetic-password') throw new Error('ES3 密码错误');
      return unlocked;
    });
    vi.mocked(api.applySaveEdits).mockResolvedValue({ ...unlocked, revision: 'revision-2' });
    const view = render(<SaveEditor game={game} onClose={vi.fn()} />);
    const password = await screen.findByLabelText('ES3 密码');
    expect((password as HTMLInputElement).type).toBe('password');
    expect((screen.getByRole('button', { name: '保存修改' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.change(password, { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: '解锁存档' }));
    await screen.findByText('Error: ES3 密码错误');
    expect(api.applySaveEdits).not.toHaveBeenCalled();
    fireEvent.change(password, { target: { value: 'synthetic-password' } });
    fireEvent.click(screen.getByRole('button', { name: '解锁存档' }));
    fireEvent.change(await screen.findByLabelText('金钱'), { target: { value: '25' } });
    expect(screen.queryByLabelText('ES3 密码')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '保存修改 (1)' }));
    const saved = await screen.findByText('已保存，请回游戏重新读档。');
    expect(saved.querySelector('.save-success-mark')).toBeTruthy();
    expect(api.applySaveEdits).toHaveBeenLastCalledWith(
      'game',
      'one',
      'revision-1',
      [{ id: '金钱', value: 25 }],
      undefined,
      'synthetic-password',
    );
    fireEvent.change(screen.getByLabelText('存档槽位'), { target: { value: 'two' } });
    await waitFor(() => expect(api.readEditableSave).toHaveBeenLastCalledWith('game', 'two'));
    await screen.findByLabelText('姓名');
    fireEvent.change(screen.getByLabelText('存档槽位'), { target: { value: 'one' } });
    await waitFor(() =>
      expect(api.readEditableSave).toHaveBeenLastCalledWith('game', 'one', 'synthetic-password'),
    );
    view.unmount();
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    await screen.findByLabelText('ES3 密码');
    expect(api.readEditableSave).toHaveBeenLastCalledWith('game', 'one');
  });
  it('edits Naninovel through the existing fields and keeps drafts when the file revision changes', async () => {
    const nani = doc();
    nani.slot.format = 'Naninovel';
    nani.slot.name = 'GameSave001.nson';
    vi.mocked(api.listEditableSaves).mockResolvedValue({
      detected_locations: [],
      slots: [nani.slot],
      warnings: [],
    });
    vi.mocked(api.readEditableSave).mockResolvedValue(nani);
    vi.mocked(api.applySaveEdits).mockRejectedValue('存档已被游戏更新，请刷新');
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText('金钱'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改 (1)' }));
    await screen.findByText('存档已被游戏更新，请刷新');
    expect((screen.getByLabelText('金钱') as HTMLInputElement).value).toBe('25');
    expect(api.applySaveEdits).toHaveBeenCalledWith('game', 'one', 'revision-1', [
      { id: '金钱', value: 25 },
    ]);
    expect(screen.queryByLabelText('ES3 密码')).toBeNull();
    expect(screen.getByText('复杂对象只读')).toBeTruthy();
  });
  it.each([
    ['number', 9876.25, '9876.25'],
    ['number', 0, '0'],
    ['boolean', false, 'false'],
    ['boolean', true, 'true'],
    ['string', '勇者 ExampleValue', 'examplevalue'],
    ['null', null, 'none'],
    ['string_set', ['cg_alpha', 'cg_beta'], 'cg_beta'],
  ] as [SaveField['kind'], SaveField['value'], string][])(
    'searches %s values using %s',
    async (kind, value, needle) => {
      const original = doc();
      original.fields = [
        field('target', Array.isArray(value) ? [...value] : value, kind),
        field('other', 'unrelated', 'string'),
      ];
      vi.mocked(api.readEditableSave).mockResolvedValue(original);
      render(<SaveEditor game={game} onClose={vi.fn()} />);
      await screen.findByText('target');
      fireEvent.change(screen.getByRole('textbox', { name: '存档字段' }), {
        target: { value: needle },
      });
      expect(screen.getByText('target')).toBeTruthy();
      expect(screen.queryByText('other')).toBeNull();
      expect(document.querySelector('.save-value-preview mark')?.textContent?.toLowerCase()).toBe(
        needle,
      );
      expect(api.applySaveEdits).not.toHaveBeenCalled();
    },
  );

  it('registers current save drafts with window close protection and preserves them on failed save', async () => {
    const guards = new Map() as NonNullable<ContextType<typeof WindowCloseGuards>>;
    const { unmount } = render(
      <WindowCloseGuards.Provider value={guards}>
        <SaveEditor game={game} onClose={vi.fn()} />
      </WindowCloseGuards.Provider>,
    );
    await screen.findByLabelText('金钱');
    await waitFor(() => expect([...guards.values()][0].busy).toBe(false));
    expect([...guards.values()][0].dirty).toBe(false);
    fireEvent.change(screen.getByLabelText('金钱'), { target: { value: '25' } });
    expect([...guards.values()][0].dirty).toBe(true);
    vi.mocked(api.applySaveEdits).mockRejectedValueOnce(new Error('fixture write failed'));
    await act(async () => {
      expect(await [...guards.values()][0].save()).toBe(false);
    });
    expect([...guards.values()][0].dirty).toBe(true);
    await act(async () => {
      expect(await [...guards.values()][0].save()).toBe(true);
    });
    expect([...guards.values()][0].dirty).toBe(false);
    expect(api.applySaveEdits).toHaveBeenLastCalledWith('game', 'one', 'revision-1', [
      { id: '金钱', value: 25 },
    ]);
    unmount();
    expect(guards.size).toBe(0);
  });
  it('expands container children and searches collapsed paths without losing pending edits', async () => {
    const original = doc();
    original.fields = [
      { ...field('data', null, 'container'), editable: false, type_name: 'dict', child_count: 1 },
      {
        ...field('child', 5, 'number'),
        name: 'data["money"]',
        path: 'data["money"]',
        parent_id: 'data',
        type_name: 'int',
      },
    ];
    vi.mocked(api.readEditableSave).mockResolvedValue(original);
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    const expand = await screen.findByRole('button', { name: '展开 data' });
    expect(screen.queryByLabelText('data["money"]')).toBeNull();
    fireEvent.click(expand);
    fireEvent.change(screen.getByLabelText('data["money"]'), { target: { value: '19' } });
    fireEvent.click(screen.getByRole('button', { name: '收起 data' }));
    fireEvent.change(screen.getByRole('textbox', { name: '存档字段' }), {
      target: { value: '19' },
    });
    expect((screen.getByLabelText('data["money"]') as HTMLInputElement).value).toBe('19');
    fireEvent.change(screen.getByRole('textbox', { name: '存档字段' }), { target: { value: '5' } });
    expect((screen.getByLabelText('data["money"]') as HTMLInputElement).value).toBe('19');
    fireEvent.change(screen.getByRole('textbox', { name: '存档字段' }), { target: { value: '' } });
    expect(screen.queryByLabelText('data["money"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '只看已修改' }));
    expect((screen.getByLabelText('data["money"]') as HTMLInputElement).value).toBe('19');
    fireEvent.click(screen.getByRole('button', { name: '保存修改 (1)' }));
    await waitFor(() =>
      expect(api.applySaveEdits).toHaveBeenCalledWith('game', 'one', 'revision-1', [
        { id: 'child', value: 19 },
      ]),
    );
    await screen.findByText('已保存，请回游戏重新读档。');
    expect(
      (screen.getByRole('button', { name: '只看已修改', pressed: false }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it('requires explicit null initialization and submits the selected numeric type', async () => {
    const original = doc();
    original.fields = [{ ...field('optional', null, 'null'), type_name: 'NoneType' }];
    vi.mocked(api.readEditableSave).mockResolvedValue(original);
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '设置值…' }));
    const popup = screen.getByRole('dialog', { name: '设置空值 · optional' });
    fireEvent.change(within(popup).getByRole('combobox', { name: '空值初始化类型' }), {
      target: { value: 'number' },
    });
    fireEvent.click(within(popup).getByRole('button', { name: '应用到待保存修改' }));
    expect(within(popup).getByRole('alert').textContent).toContain('有效数值');
    fireEvent.change(within(popup).getByLabelText('初始化值'), { target: { value: '2.75' } });
    fireEvent.click(within(popup).getByRole('button', { name: '应用到待保存修改' }));
    expect(api.applySaveEdits).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '保存修改 (1)' }));
    await waitFor(() =>
      expect(api.applySaveEdits).toHaveBeenCalledWith('game', 'one', 'revision-1', [
        { id: 'optional', value: 2.75 },
      ]),
    );
  });

  it('edits known set members as a draft, rejects duplicates and preserves the trust flow', async () => {
    const original = renpyDoc('one', 'foreign');
    original.slot.format = 'Persistent';
    original.fields = [
      {
        ...field('gallery_unlocked', ['cg_a', 'cg_b'], 'string_set', 'persistent'),
        type_name: 'renpy.revertable.RevertableSet',
        child_count: 2,
      },
    ];
    vi.mocked(api.listEditableSaves).mockResolvedValue({
      detected_locations: [],
      slots: [original.slot],
      warnings: [],
    });
    vi.mocked(api.readEditableSave).mockResolvedValue(original);
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '编辑成员 (2)' }));
    const popup = screen.getByRole('dialog', { name: '编辑集合成员 · gallery_unlocked' });
    fireEvent.change(within(popup).getByLabelText('集合成员'), { target: { value: 'cg_b\ncg_b' } });
    fireEvent.click(within(popup).getByRole('button', { name: '应用到待保存修改' }));
    expect(within(popup).getByRole('alert').textContent).toContain('不能重复');
    fireEvent.change(within(popup).getByLabelText('集合成员'), {
      target: { value: 'cg_new\ncg_b' },
    });
    fireEvent.click(within(popup).getByRole('button', { name: '应用到待保存修改' }));
    expect(api.applySaveEdits).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '保存修改 (1)' }));
    await confirmSource();
    await waitFor(() =>
      expect(api.applySaveEdits).toHaveBeenCalledWith(
        'game',
        'one',
        'revision-1',
        [{ id: 'gallery_unlocked', value: ['cg_b', 'cg_new'] }],
        true,
      ),
    );
  });

  it('confirms a foreign associated save and trusts the revision returned by successful writes', async () => {
    const original = renpyDoc();
    vi.mocked(api.readEditableSave).mockResolvedValue(original);
    // Keep the status non-local to exercise the session confirmation cache independently.
    const saved = { ...original, revision: 'revision-2', fields: [field('金钱', 9, 'number')] };
    vi.mocked(api.applySaveEdits).mockResolvedValue(saved);
    vi.mocked(api.resignRenpySave).mockResolvedValue({ ...saved, revision: 'revision-3' });
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText('金钱'), { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改 (1)' }));
    expect(api.applySaveEdits).not.toHaveBeenCalled();
    await confirmSource();
    await screen.findByText('已保存，请回游戏重新读档。');
    expect(api.applySaveEdits).toHaveBeenCalledWith(
      'game',
      'one',
      'revision-1',
      [{ id: '金钱', value: 9 }],
      true,
    );
    fireEvent.click(screen.getByRole('button', { name: '重新签名为本机存档' }));
    await screen.findByText(/已重新签名为本机存档，内容未修改/);
    expect(api.resignRenpySave).toHaveBeenLastCalledWith('game', 'one', 'revision-2', true);
    fireEvent.click(screen.getByRole('button', { name: '重新签名为本机存档' }));
    await waitFor(() =>
      expect(api.resignRenpySave).toHaveBeenLastCalledWith('game', 'one', 'revision-3', true),
    );
    expect(screen.queryByRole('dialog', { name: '确认外部存档来源可信' })).toBeNull();
  });
  it.each([false, true])(
    'does not reuse confirmation after refreshing a changed revision or switching slots (external=%s)',
    async (external) => {
      const one = renpyDoc(),
        two = renpyDoc('two');
      one.slot.external = two.slot.external = external;
      const documents = { one, two };
      vi.mocked(api.listEditableSaves).mockResolvedValue({
        detected_locations: [],
        slots: [one.slot, two.slot],
        warnings: [],
      });
      vi.mocked(api.readEditableSave).mockImplementation(
        async (_game, id) => documents[id as keyof typeof documents],
      );
      vi.mocked(api.resignRenpySave).mockRejectedValue('写回失败');
      render(<SaveEditor game={game} onClose={vi.fn()} />);
      await screen.findByText('签名：外来有效');
      const resign = () =>
        fireEvent.click(screen.getByRole('button', { name: '重新签名为本机存档' }));
      resign();
      await confirmSource();
      await screen.findByRole('alert');
      resign();
      await waitFor(() => expect(api.resignRenpySave).toHaveBeenCalledTimes(2));
      await screen.findByRole('alert');
      expect(screen.queryByRole('dialog', { name: '确认外部存档来源可信' })).toBeNull();
      fireEvent.change(screen.getByRole('combobox', { name: '存档槽位' }), {
        target: { value: 'two' },
      });
      await waitFor(() =>
        expect(
          (screen.getByRole('combobox', { name: '存档槽位' }) as HTMLSelectElement).value,
        ).toBe('two'),
      );
      resign();
      await confirmSource();
      await screen.findByRole('alert');
      expect(api.resignRenpySave).toHaveBeenLastCalledWith('game', 'two', 'revision-1', true);
      fireEvent.change(screen.getByRole('combobox', { name: '存档槽位' }), {
        target: { value: 'one' },
      });
      await waitFor(() =>
        expect(
          (screen.getByRole('combobox', { name: '存档槽位' }) as HTMLSelectElement).value,
        ).toBe('one'),
      );
      resign();
      await screen.findByRole('alert');
      expect(api.resignRenpySave).toHaveBeenCalledTimes(4);
      documents.one = {
        ...one,
        revision: 'changed-revision',
        slot: { ...one.slot, modified: 2000 },
      };
      fireEvent.click(screen.getByRole('button', { name: '刷新' }));
      await waitFor(() => expect(api.readEditableSave).toHaveBeenCalledTimes(4));
      await waitFor(() =>
        expect((screen.getByRole('button', { name: '刷新' }) as HTMLButtonElement).disabled).toBe(
          false,
        ),
      );
      resign();
      expect(api.resignRenpySave).toHaveBeenCalledTimes(4);
      await confirmSource();
      await screen.findByRole('alert');
      expect(api.resignRenpySave).toHaveBeenLastCalledWith('game', 'one', 'changed-revision', true);
    },
  );
  it.each([false, true])(
    'saves local-trusted RenPy files without confirmation (external=%s)',
    async (external) => {
      const local = renpyDoc('one', 'local');
      local.slot.external = external;
      vi.mocked(api.readEditableSave).mockResolvedValue(local);
      vi.mocked(api.applySaveEdits).mockResolvedValue({ ...local, revision: 'new-local' });
      render(<SaveEditor game={game} onClose={vi.fn()} />);
      fireEvent.change(await screen.findByLabelText('金钱'), { target: { value: '9' } });
      fireEvent.click(screen.getByRole('button', { name: '保存修改 (1)' }));
      await screen.findByText('已保存，请回游戏重新读档。');
      expect(api.applySaveEdits).toHaveBeenCalledWith(
        'game',
        'one',
        'revision-1',
        [{ id: '金钱', value: 9 }],
        false,
      );
      expect(screen.queryByRole('dialog', { name: '确认外部存档来源可信' })).toBeNull();
    },
  );
  it('offers RenPy Variables and Persistent tabs with dirty slot-switch confirmation', async () => {
    const normal = doc();
    normal.slot.format = 'RenPy';
    const other = renpyDoc('two');
    other.fields[0].value = 17;
    const persistent = doc('persistent');
    persistent.slot.format = 'Persistent';
    persistent.fields = [field('persistent.money', 10, 'number', 'persistent')];
    vi.mocked(api.listEditableSaves).mockResolvedValue({
      detected_locations: [],
      slots: [normal.slot, other.slot, persistent.slot],
      warnings: [],
    });
    vi.mocked(api.readEditableSave).mockImplementation(async (_game, id) =>
      id === 'persistent' ? persistent : id === 'two' ? other : normal,
    );
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText('金钱'), { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: '对比存档' }));
    await screen.findByText('+12');
    fireEvent.click(screen.getByRole('button', { name: '仅看对比结果' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Persistent' }));
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(screen.getByRole('button', { name: '对比结果 (1)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Persistent' }));
    expect(api.readEditableSave).toHaveBeenCalledTimes(2);
    fireEvent.click(
      within(await screen.findByRole('dialog', { name: '放弃未保存的存档修改？' })).getByRole(
        'button',
        { name: '放弃修改' },
      ),
    );
    await screen.findByLabelText('persistent.money');
    expect(screen.getByRole('tab', { name: 'Persistent' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Variables' }));
    await screen.findByLabelText('金钱');
  });
  it('virtualizes large field lists and preserves edits after scrolling and filtering', async () => {
    for (const prop of ['offsetHeight', 'clientHeight'] as const)
      vi.spyOn(HTMLElement.prototype, prop, 'get').mockImplementation(function (this: HTMLElement) {
        return this.classList.contains('save-editor-fields') ? 300 : 0;
      });
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(700);
    const document = doc();
    document.fields = Array.from({ length: 300 }, (_, i) => field(`变量 ${i}`, i, 'number'));
    vi.mocked(api.readEditableSave).mockResolvedValue(document);
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText('变量 0'), { target: { value: '123' } });
    expect(screen.queryByLabelText('变量 299')).toBeNull();
    const viewport = screen.getByRole('region', { name: '存档字段' });
    fireEvent.scroll(viewport, { target: { scrollTop: 16500 } });
    await screen.findByLabelText('变量 299');
    fireEvent.change(screen.getByRole('textbox', { name: '存档字段' }), {
      target: { value: '/path/变量 0' },
    });
    expect(((await screen.findByLabelText('变量 0')) as HTMLInputElement).value).toBe('123');
    expect(
      (screen.getByRole('button', { name: '保存修改 (1)' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });
  it('loads associated slots and saves typed multiple edits while the game is playing', async () => {
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText('金钱'), { target: { value: '25' } });
    fireEvent.change(screen.getByLabelText('姓名'), { target: { value: 'new' } });
    expect(screen.getAllByText('已修改')).toHaveLength(2);
    expect(screen.getByText('5 → 25')).toBeTruthy();
    expect(screen.getByText('勇者 → new')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '保存修改 (2)' }));
    await waitFor(() =>
      expect(api.applySaveEdits).toHaveBeenCalledWith('game', 'one', 'revision-1', [
        { id: '金钱', value: 25 },
        { id: '姓名', value: 'new' },
      ]),
    );
    await screen.findByText('已保存，请回游戏重新读档。');
    expect((screen.getByRole('button', { name: '保存修改' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
  it('filters pending edits across categories and combines the filter with search', async () => {
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    await screen.findByLabelText('金钱');
    fireEvent.click(screen.getByRole('tab', { name: '开关' }));
    fireEvent.click(screen.getByRole('switch', { name: '旗标' }));
    expect((screen.getByRole('switch') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('tab', { name: '变量 / 数值' }));
    fireEvent.change(screen.getByRole('textbox', { name: '存档字段' }), {
      target: { value: '/path/姓名' },
    });
    expect(screen.getByLabelText('姓名')).toBeTruthy();
    expect(screen.queryByLabelText('金钱')).toBeNull();
    expect(
      (screen.getByRole('button', { name: '保存修改 (1)' }) as HTMLButtonElement).disabled,
    ).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '只看已修改' }));
    expect(screen.queryByLabelText('姓名')).toBeNull();
    expect(screen.queryByRole('switch', { name: /旗标/ })).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: '存档字段' }), { target: { value: '' } });
    expect(screen.getByRole('switch', { name: /旗标/, checked: true })).toBeTruthy();
    expect(screen.queryByLabelText('金钱')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '只看已修改' }));
    expect(screen.getByLabelText('金钱')).toBeTruthy();
    expect(screen.queryByRole('switch', { name: /旗标/ })).toBeNull();
  });
  it('confirms discarding dirty edits for slot switching, refresh and closing', async () => {
    const close = vi.fn();
    render(<SaveEditor game={game} onClose={close} />);
    fireEvent.change(await screen.findByLabelText('金钱'), { target: { value: '8' } });
    fireEvent.change(screen.getByRole('combobox', { name: '存档槽位' }), {
      target: { value: 'two' },
    });
    const confirm = await screen.findByRole('dialog', { name: '放弃未保存的存档修改？' });
    expect(api.readEditableSave).toHaveBeenCalledTimes(1);
    fireEvent.click(within(confirm).getByRole('button', { name: '继续编辑' }));
    expect((screen.getByLabelText('金钱') as HTMLInputElement).value).toBe('8');
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    fireEvent.click(
      within(await screen.findByRole('dialog', { name: '放弃未保存的存档修改？' })).getByRole(
        'button',
        { name: '放弃修改' },
      ),
    );
    await waitFor(() =>
      expect((screen.getByLabelText('金钱') as HTMLInputElement).value).toBe('5'),
    );
    fireEvent.change(screen.getByLabelText('金钱'), { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));
    fireEvent.click(
      within(await screen.findByRole('dialog', { name: '放弃未保存的存档修改？' })).getByRole(
        'button',
        { name: '放弃修改' },
      ),
    );
    expect(close).toHaveBeenCalledTimes(1);
  });
  it('explains missing slots and persistent runtime overwrite risk', async () => {
    vi.mocked(api.listEditableSaves).mockResolvedValueOnce({
      detected_locations: [],
      slots: [],
      warnings: [],
    });
    const view = render(<SaveEditor game={game} onClose={vi.fn()} />);
    await screen.findByText(/支持 MV、MZ、Ren’Py/);
    expect(api.readEditableSave).not.toHaveBeenCalled();
    view.unmount();
    const document = doc();
    document.slot.format = 'Persistent';
    document.fields = [field('money', 8, 'number', 'persistent')];
    vi.mocked(api.readEditableSave).mockResolvedValue(document);
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    await screen.findByLabelText('money');
    expect(screen.getByText(/运行中的游戏可能再次覆盖它/)).toBeTruthy();
  });
  it('remembers the selected normal RenPy slot across Persistent and falls back only when removed', async () => {
    const one = doc('one'),
      two = doc('two'),
      persistent = doc('persistent');
    one.slot.format = two.slot.format = 'RenPy';
    persistent.slot.format = 'Persistent';
    persistent.fields = [field('persistent.money', 10, 'number', 'persistent')];
    const documents = { one, two, persistent };
    vi.mocked(api.listEditableSaves).mockResolvedValue({
      detected_locations: [],
      slots: [one.slot, two.slot, persistent.slot],
      warnings: [],
    });
    vi.mocked(api.readEditableSave).mockImplementation(
      async (_game, id) => documents[id as keyof typeof documents],
    );
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    await screen.findByLabelText('金钱');
    const selection = screen.getByRole('combobox', { name: '存档槽位' });
    fireEvent.change(selection, { target: { value: 'two' } });
    await waitFor(() => expect(api.readEditableSave).toHaveBeenLastCalledWith('game', 'two'));
    await screen.findByLabelText('金钱');
    fireEvent.click(screen.getByRole('tab', { name: 'Persistent' }));
    await screen.findByLabelText('persistent.money');
    fireEvent.click(screen.getByRole('tab', { name: 'Variables' }));
    await waitFor(() => expect(api.readEditableSave).toHaveBeenLastCalledWith('game', 'two'));
    await screen.findByLabelText('金钱');
    fireEvent.click(screen.getByRole('tab', { name: 'Persistent' }));
    await screen.findByLabelText('persistent.money');
    vi.mocked(api.listEditableSaves).mockResolvedValue({
      detected_locations: [],
      slots: [one.slot, persistent.slot],
      warnings: [],
    });
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(api.listEditableSaves).toHaveBeenCalledTimes(2));
    await screen.findByLabelText('persistent.money');
    fireEvent.click(screen.getByRole('tab', { name: 'Variables' }));
    await waitFor(() => expect(api.readEditableSave).toHaveBeenLastCalledWith('game', 'one'));
  });
  it('resigns without edits even when complex pickle fields cannot be displayed', async () => {
    const normal = doc();
    normal.slot.format = 'RenPy';
    normal.fields = [];
    normal.signature = { status: 'invalid', can_resign: true, reason: null };
    vi.mocked(api.readEditableSave).mockResolvedValue(normal);
    vi.mocked(api.resignRenpySave).mockResolvedValue({
      ...normal,
      signature: { status: 'local', can_resign: true, reason: null },
    });
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    await screen.findByText('签名：签名无效');
    expect((screen.getByRole('button', { name: '保存修改' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.click(screen.getByRole('button', { name: '重新签名为本机存档' }));
    fireEvent.click(
      within(await screen.findByRole('dialog', { name: '确认外部存档来源可信' })).getByRole(
        'button',
        { name: '来源可信，继续' },
      ),
    );
    await screen.findByText('签名：本机可信');
    expect(api.resignRenpySave).toHaveBeenCalledWith('game', 'one', 'revision-1', true);
    expect(api.applySaveEdits).not.toHaveBeenCalled();
  });
  it('requires trust confirmation before the first external write and releases picker grants', async () => {
    const normal = doc();
    normal.slot.format = 'RenPy';
    const external = {
      ...normal,
      slot: { ...normal.slot, id: 'external-grant', external: true },
      signature: { status: 'unsigned' as const, can_resign: true, reason: null },
    };
    vi.mocked(api.readEditableSave).mockResolvedValue(normal);
    vi.mocked(api.chooseExternalRenpySave).mockResolvedValue(external);
    vi.mocked(api.resignRenpySave).mockResolvedValue({
      ...external,
      revision: 'signed',
      signature: { status: 'local', can_resign: true, reason: null },
    });
    const view = render(<SaveEditor game={game} onClose={vi.fn()} />);
    await screen.findByLabelText('金钱');
    fireEvent.click(screen.getByRole('button', { name: '选择外部 Ren’Py 存档' }));
    await screen.findByText('签名：无签名');
    fireEvent.click(screen.getByRole('button', { name: '重新签名为本机存档' }));
    const warning = await screen.findByRole('dialog', { name: '确认外部存档来源可信' });
    expect(api.resignRenpySave).not.toHaveBeenCalled();
    fireEvent.click(within(warning).getByRole('button', { name: '来源可信，继续' }));
    await screen.findByText('签名：本机可信');
    expect(api.resignRenpySave).toHaveBeenCalledWith('game', 'external-grant', 'revision-1', true);
    fireEvent.click(screen.getByRole('button', { name: '重新签名为本机存档' }));
    await waitFor(() => expect(api.resignRenpySave).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('dialog', { name: '确认外部存档来源可信' })).toBeNull();
    view.unmount();
    expect(api.releaseExternalSaves).toHaveBeenCalledWith('game');
  });
  it('confirms dirty edits before resigning and preserves the current slot when the picker is cancelled', async () => {
    const normal = doc();
    normal.slot.format = 'RenPy';
    normal.signature = { status: 'foreign', can_resign: true, reason: null };
    vi.mocked(api.readEditableSave).mockResolvedValue(normal);
    vi.mocked(api.chooseExternalRenpySave).mockResolvedValue(null);
    vi.mocked(api.resignRenpySave).mockResolvedValue(normal);
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText('金钱'), { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: '重新签名为本机存档' }));
    const confirmation = await screen.findByRole('dialog', { name: '放弃未保存的存档修改？' });
    expect(api.resignRenpySave).not.toHaveBeenCalled();
    fireEvent.click(within(confirmation).getByRole('button', { name: '继续编辑' }));
    expect((screen.getByLabelText('金钱') as HTMLInputElement).value).toBe('9');
    fireEvent.click(screen.getByRole('button', { name: '选择外部 Ren’Py 存档' }));
    fireEvent.click(
      within(await screen.findByRole('dialog', { name: '放弃未保存的存档修改？' })).getByRole(
        'button',
        { name: '放弃修改' },
      ),
    );
    await waitFor(() => expect(api.chooseExternalRenpySave).toHaveBeenCalled());
    await screen.findByText('签名：外来有效');
  });
  it('shows missing signing key reason and disables resign without hiding the document', async () => {
    const normal = doc();
    normal.slot.format = 'RenPy';
    normal.signature = { status: 'unknown', can_resign: false, reason: '缺少本机 signing-key' };
    normal.warnings = ['缺少本机 signing-key'];
    vi.mocked(api.readEditableSave).mockResolvedValue(normal);
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    await screen.findByText('签名：无法判断');
    expect(screen.getByText('缺少本机 signing-key')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: '重新签名为本机存档' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

it('drops the previous editable document when the replacement slot fails to load', async () => {
  render(<SaveEditor game={game} onClose={vi.fn()} />);
  await screen.findByLabelText('金钱');
  vi.mocked(api.listEditableSaves).mockResolvedValue({
    detected_locations: [],
    warnings: [],
    slots: [doc('two').slot],
  });
  vi.mocked(api.readEditableSave).mockRejectedValue('bad slot');
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await screen.findByText('bad slot');
  expect((screen.getByLabelText('存档槽位') as HTMLSelectElement).value).toBe('two');
  expect(screen.queryByLabelText('金钱')).toBeNull();
  expect(api.applySaveEdits).not.toHaveBeenCalled();
});

it('keeps mixed newlines in text edits and lets a single field be restored', async () => {
  const original = 'first\r\nsecond\nthird';
  vi.mocked(api.readEditableSave).mockResolvedValue({
    ...doc(),
    fields: [field('说明', original, 'string'), field('金钱', 5, 'number')],
  });
  render(<SaveEditor game={game} onClose={vi.fn()} />);
  const open = await screen.findByRole('button', { name: '编辑文本 · 说明' });
  fireEvent.change(screen.getByLabelText('金钱'), { target: { value: '20' } });
  fireEvent.click(open);
  const textarea = screen.getByLabelText('文本内容') as HTMLTextAreaElement;
  expect(textarea.value).toBe('first\nsecond\nthird');
  fireEvent.change(textarea, { target: { value: textarea.value + '!' } });
  fireEvent.click(screen.getByRole('button', { name: '应用到待保存修改' }));
  fireEvent.click(screen.getByRole('button', { name: '恢复原值 · 金钱' }));
  fireEvent.click(screen.getByRole('button', { name: '保存修改 (1)' }));
  await waitFor(() =>
    expect(api.applySaveEdits).toHaveBeenCalledWith('game', 'one', 'revision-1', [
      { id: '说明', value: original + '!' },
    ]),
  );
});

describe('read-only slot comparison', () => {
  it('matches unique paths across reordered IDs, ignoring unsafe numbers, containers and ambiguous keys', () => {
    const left = doc();
    const right = doc('two');
    left.fields.push(
      field('a', 0.1, 'number'),
      field('b', 1, 'number'),
      field('重复', 1, 'number'),
      field('重复', 2, 'number'),
      field('big', Number.MAX_SAFE_INTEGER + 1, 'number'),
      field('Set', null, 'container'),
    );
    right.fields = [
      field('重复', 9, 'number'),
      field('big', 0, 'number'),
      field('Set', true, 'boolean'),
      { ...field('a', 0.3, 'number'), id: 'b' },
      { ...field('b', 1, 'number'), id: 'a' },
      field('extra', 1, 'number'),
    ];
    expect(compareSaves(left, right)).toMatchObject({
      matched: 2,
      changes: [{ before: { id: 'a' }, after: { id: 'b' }, delta: 0.2 }],
    });
    expect(compareSaves(right, left).changes).toHaveLength(1);
  });
  it.each([
    [10000.1, 10000.3, 0.2],
    [1000000.1, 1000000.3, 0.2],
    [1000000, 1000000.0000000001, 1e-10],
    [1e-12, 1.01e-12, 1e-14],
    [0, Number.MIN_VALUE, Number.MIN_VALUE],
  ])('uses the displayed decimal difference between %s and %s', (a, b, expected) => {
    const left = { ...doc(), fields: [field('金钱', a, 'number')] };
    const right = { ...doc('two'), fields: [field('金钱', b, 'number')] };
    expect(compareSaves(left, right).changes[0].delta).toBe(expected);
    expect(compareSaves(right, left).changes[0].delta).toBe(-expected);
  });
  it('keeps exact decimal matches when narrowing large values by amount', async () => {
    const left = doc();
    const right = doc('two');
    left.fields[0].value = 1000000.1;
    right.fields[0].value = 1000000.3;
    left.fields.push(field('经验', 1000000.1, 'number'));
    right.fields.push(field('经验', 1000000.3000000002, 'number'));
    vi.mocked(api.readEditableSave).mockResolvedValueOnce(left).mockResolvedValueOnce(right);
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    await screen.findByLabelText('金钱');
    fireEvent.click(screen.getByRole('button', { name: '对比存档' }));
    const modal = within(await screen.findByRole('dialog', { name: '对比存档' }));
    const list = within(await modal.findByRole('region', { name: '存档差异' }));
    const click = (name: string) => fireEvent.click(modal.getByRole('button', { name }));
    expect(list.getByText('经验')).toBeTruthy();
    click('变化量');
    fireEvent.change(modal.getByLabelText('数值变化量'), { target: { value: '0.2' } });
    expect(list.getByText('+0.2')).toBeTruthy();
    click('限定当前结果');
    click('全部变化');
    expect(list.getByText('金钱')).toBeTruthy();
    expect(list.queryByText('经验')).toBeNull();
  });
  it('filters saved values in either direction and keeps unsaved edits intact', async () => {
    const other = doc('two');
    other.fields[0].value = 105;
    other.fields[2].value = true;
    vi.mocked(api.readEditableSave).mockResolvedValueOnce(doc()).mockResolvedValueOnce(other);
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText('金钱'), { target: { value: '42' } });
    fireEvent.click(screen.getByRole('button', { name: '对比存档' }));
    const modal = within(await screen.findByRole('dialog', { name: '对比存档' }));
    const list = within(await modal.findByRole('region', { name: '存档差异' }));
    const click = (name: string) => fireEvent.click(modal.getByRole('button', { name }));
    expect(list.getByText('+100')).toBeTruthy();
    expect(list.getByText('true')).toBeTruthy();
    expect(list.queryByText('姓名')).toBeNull();
    click('增加');
    expect(list.queryByText('true')).toBeNull();
    click('限定当前结果');
    click('全部变化');
    expect(list.queryByText('true')).toBeNull();
    click('取消限定 (1)');
    expect(list.getByText('true')).toBeTruthy();
    click('增加');
    click('交换对比方向');
    expect(list.queryByText('金钱')).toBeNull();
    click('减少');
    expect(list.getByText('-100')).toBeTruthy();
    click('变化量');
    const amount = modal.getByLabelText('数值变化量');
    fireEvent.change(amount, { target: { value: '-10' } });
    expect(list.queryByText('金钱')).toBeNull();
    fireEvent.change(amount, { target: { value: '-100' } });
    expect(list.getByText('金钱')).toBeTruthy();
    click('指定值');
    fireEvent.change(modal.getByLabelText('原值'), { target: { value: '105' } });
    fireEvent.change(modal.getByLabelText('目标值'), { target: { value: '5' } });
    expect(list.getByText('金钱')).toBeTruthy();
    fireEvent.change(modal.getByLabelText('搜索差异'), { target: { value: '旗标' } });
    expect(list.queryByText('金钱')).toBeNull();
    click('返回编辑器');
    expect(screen.getByLabelText('金钱')).toHaveProperty('value', '42');
    expect(api.readEditableSave).toHaveBeenCalledTimes(2);
    expect(api.applySaveEdits).not.toHaveBeenCalled();
    expect(api.resignRenpySave).not.toHaveBeenCalled();
  });
  it('ignores stale reads and never shows results for locked, failed or incompatible slots', async () => {
    const foreign = renpyDoc('other');
    vi.mocked(api.listEditableSaves).mockResolvedValue({
      detected_locations: [],
      warnings: [],
      slots: [doc().slot, doc('two').slot, doc('three').slot, foreign.slot],
    });
    let finish!: (value: SaveDocument) => void;
    vi.mocked(api.readEditableSave)
      .mockResolvedValueOnce(doc())
      .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
      .mockResolvedValueOnce({ ...doc('three'), password_required: true })
      .mockRejectedValueOnce(new Error('读取失败'))
      .mockResolvedValueOnce(doc('three'));
    render(<SaveEditor game={game} onClose={vi.fn()} />);
    await screen.findByLabelText('金钱');
    fireEvent.click(screen.getByRole('button', { name: '对比存档' }));
    const select = screen.getByLabelText('对比槽位');
    expect(within(select).getAllByRole('option')).toHaveLength(2);
    fireEvent.change(select, { target: { value: 'three' } });
    await screen.findByText(/请先在编辑器中解锁/);
    await act(async () => finish(doc('two')));
    expect(screen.queryByRole('region', { name: '存档差异' })).toBeNull();
    fireEvent.change(select, { target: { value: 'two' } });
    await screen.findByText(/读取失败/);
    fireEvent.change(select, { target: { value: 'three' } });
    await screen.findByText('共有简单字段的值相同。');
  });
});
it('ignores identical paths under different containers', () => {
  const a = renpyDoc(),
    b = renpyDoc('two');
  a.fields = [
    { ...field('a', null, 'container'), path: 'store.inventory', type_name: 'list' },
    { ...field('a/i0', 5, 'number'), parent_id: 'a', path: 'store.inventory[0]' },
  ];
  b.fields = [
    { ...field('b', null, 'container'), path: 'store.inventory', type_name: 'dict' },
    { ...field('b/d0', 8, 'number'), parent_id: 'b', path: 'store.inventory[0]' },
  ];
  expect(compareSaves(a, b).matched).toBe(0);
});
it('distinguishes typed Godot keys from the same display string', () => {
  const a = doc(),
    b = doc('two');
  a.fields = [{ ...field('/[int 1]', 1, 'number'), key_type: 'int' }];
  b.fields = [{ ...field('/[int 1]', 2, 'number'), key_type: 'String' }];
  expect(compareSaves(a, b).matched).toBe(0);
});

it('locates the current slot after reversal, expands ancestors and preserves another draft', async () => {
  const left = doc(),
    right = doc('two');
  for (const d of [left, right]) {
    d.fields.push(field('背包', null, 'container', 'switches'), {
      ...field('物品', d === left ? 3 : 5, 'number', 'switches'),
      id: d === left ? 'local' : 'remote',
      parent_id: '背包',
    });
  }
  vi.mocked(api.readEditableSave).mockResolvedValueOnce(left).mockResolvedValueOnce(right);
  render(<SaveEditor game={game} onClose={vi.fn()} />);
  fireEvent.change(await screen.findByLabelText('金钱'), { target: { value: '42' } });
  const click = async (name: string) =>
    fireEvent.click(await screen.findByRole('button', { name }));
  await click('只看已修改');
  await click('对比存档');
  await click('交换对比方向');
  await click('定位 物品');
  expect(screen.getByLabelText('物品')).toHaveProperty('value', '3');
  expect(screen.getByLabelText('物品').closest('.is-located')).toBeTruthy();
  expect(screen.getByRole('button', { name: '收起 背包' })).toBeTruthy();
  await click('只看已修改');
  expect(screen.getByLabelText('金钱')).toHaveProperty('value', '42');
  expect(api.applySaveEdits).not.toHaveBeenCalled();
});

it('edits filtered comparison results across categories in the original slot only', async () => {
  const other = doc('two');
  other.fields[0].value = 17;
  other.fields[2].value = true;
  vi.mocked(api.readEditableSave).mockResolvedValueOnce(doc()).mockResolvedValueOnce(other);
  render(<SaveEditor game={game} onClose={vi.fn()} />);
  await screen.findByLabelText('金钱');
  fireEvent.click(screen.getByRole('button', { name: '对比存档' }));
  await screen.findByText('+12');
  fireEvent.click(screen.getByRole('button', { name: '仅看对比结果' }));
  expect(screen.queryByLabelText('姓名')).toBeNull();
  expect(screen.getByLabelText('旗标')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('金钱'), { target: { value: '23' } });
  fireEvent.click(screen.getByRole('button', { name: '对比结果 (2)' }));
  expect(screen.getByLabelText('姓名')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '保存修改 (1)' }));
  await waitFor(() =>
    expect(api.applySaveEdits).toHaveBeenCalledWith('game', 'one', 'revision-1', [
      { id: '金钱', value: 23 },
    ]),
  );
});
