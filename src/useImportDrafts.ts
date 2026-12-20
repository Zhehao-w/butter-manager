import { useMemo, useRef, useState } from 'react';
import { api } from './api';
import { associate, mergeCandidate, versionFile, type ImportDraft } from './importDraft';
import type { Game, ImportMatch, ImportPlan, ScanCandidate } from './types';

export function useImportDrafts(gamesById: ReadonlyMap<string, Game>) {
  const [candidates, setCandidates] = useState<ScanCandidate[]>([]);
  const [choices, setChoices] = useState<Record<string, ImportDraft>>({});
  const sourcesToConfirm = useRef(new Set<string>());
  const sourceIdentities = useRef(new Map<string, string>());
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [matches, setMatches] = useState<Record<string, ImportMatch[]>>({});

  function selectSources(sources: Iterable<string>, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      for (const source of sources) {
        if (checked) next.add(source);
        else next.delete(source);
      }
      return next;
    });
  }
  function clearSources() {
    sourcesToConfirm.current.clear();
    sourceIdentities.current.clear();
    setCandidates([]);
    setChoices({});
    setMatches({});
    setSelected(new Set());
  }
  function removeSources(sources: Set<string>) {
    if (!sources.size) return;
    for (const source of sources) {
      sourcesToConfirm.current.delete(source);
      sourceIdentities.current.delete(source);
    }
    const keep = (source: string) => !sources.has(source);
    function keepEntries<T>(entries: Record<string, T>) {
      return Object.fromEntries(Object.entries(entries).filter(([source]) => keep(source)));
    }
    setCandidates((current) => current.filter((candidate) => keep(candidate.install_path)));
    setChoices(keepEntries);
    setMatches(keepEntries);
    selectSources(sources, false);
  }
  function acceptCandidates(changes: ScanCandidate[]) {
    const replaced = new Set<string>();
    for (const candidate of changes) {
      const { install_path: source, import_source_id: nextId } = candidate;
      if (!nextId) continue;
      const previous = sourceIdentities.current.get(source);
      if (previous && previous !== nextId) {
        replaced.add(source);
        sourcesToConfirm.current.add(source);
      }
      sourceIdentities.current.set(source, nextId);
    }
    setCandidates((current) => {
      const byPath = new Map(current.map((c) => [c.install_path, c]));
      for (const c of changes) byPath.set(c.install_path, c);
      return [...byPath.values()];
    });
    setChoices((current) => {
      const next = { ...current };
      for (const c of changes) {
        const source = c.install_path;
        next[source] = mergeCandidate(c, replaced.has(source) ? undefined : next[source]);
      }
      return next;
    });
    selectSources(
      changes.filter((c) => !choices[c.install_path]).map((c) => c.install_path),
      true,
    );
  }
  function acceptMatches(values: Record<string, ImportMatch[]>) {
    setMatches(values);
    setChoices((current) => {
      const next = { ...current };
      for (const [source, suggestions] of Object.entries(values))
        if (
          suggestions.length === 1 &&
          suggestions[0].auto_associate !== false &&
          next[source] &&
          !next[source].new_override &&
          !sourcesToConfirm.current.has(source) &&
          !next[source].existing_id
        )
          next[source] = associate(
            next[source],
            suggestions[0].id,
            gamesById.get(suggestions[0].id),
          );
      return next;
    });
  }
  const candidatesByPath = useMemo(
    () => new Map(candidates.map((candidate) => [candidate.install_path, candidate])),
    [candidates],
  );
  function update(source: string, change: Partial<ImportDraft>) {
    const candidate = candidatesByPath.get(source);
    const previous = choices[source];
    if (!previous || !candidate) return;
    if (change.version_manual)
      change = { ...change, versionRequest: undefined, versionError: undefined };
    if (!previous.version_manual && ('executable' in change || 'external_player' in change)) {
      const file = versionFile({ ...previous, ...change });
      if (file !== versionFile(previous)) {
        const request = Symbol();
        change = { ...change, versionRequest: request, versionError: undefined };
        const finish = (version: string, versionError?: string) =>
          setChoices((current) => {
            const choice = current[source];
            if (choice?.versionRequest !== request || choice.version_manual) return current;
            return {
              ...current,
              [source]: { ...choice, version, versionRequest: undefined, versionError },
            };
          });
        void api
          .suggestVersion(candidate.suggested_title, file)
          .then(([version]) => finish(version))
          .catch((reason) => finish('Unknown', String(reason)));
      }
    }
    setChoices((current) => ({ ...current, [source]: { ...current[source], ...change } }));
  }
  function changeAssociation(source: string, id: string | null) {
    sourcesToConfirm.current.delete(source);
    setChoices((current) => ({
      ...current,
      [source]: associate(
        current[source],
        id,
        gamesById.get(id ?? ''),
        candidatesByPath.get(source),
      ),
    }));
  }

  function restoreDraft(reviewed: ImportPlan) {
    const selections = reviewed.items.map((item) => item.selection);
    setChoices((current) => ({
      ...Object.fromEntries(selections.map((selection) => [selection.source, selection])),
      ...current,
    }));
    selectSources(
      selections.map((selection) => selection.source),
      true,
    );
    return reviewed.items.flatMap(({ selection: { source }, import_source_id: id }) => {
      if (id && sourceIdentities.current.get(source) !== id) {
        sourceIdentities.current.set(source, id);
        return [source];
      }
      return candidatesByPath.has(source) ? [] : [source];
    });
  }
  return {
    candidates,
    choices,
    selected,
    matches,
    sourcesToConfirm: sourcesToConfirm.current,
    selectSources,
    removeSources,
    clearSources,
    acceptCandidates,
    acceptMatches,
    update,
    changeAssociation,
    restoreDraft,
  };
}
