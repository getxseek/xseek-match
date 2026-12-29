import { expect, it } from 'vitest';
import { readGitStatus } from '../src/server/services/system-info';

it('takes the commit from an edge image', () => {
  expect(readGitStatus('c4a9285759c183d25ced15b7ed86f65fd0c55fec')).toEqual({
    commit: 'c4a9285',
    modified: false,
  });
});

it('ignores a value that is not a commit', () => {
  expect(readGitStatus('not-a-commit').commit).not.toBe('not-a-commit');
});
