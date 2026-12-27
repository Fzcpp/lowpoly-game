
// rev-m863-1r9l P2-1: renameEntryCore refused the root as a SOURCE but not
// as a DESTINATION — a directory moved onto '.' merged onto the root and
// stranded every child on unreachable './...' keys (readdir listed them,
// every read/stat/access spelling threw FILE_NOT_FOUND, source gone).
// A dir (or file) rename onto the root now refuses IS_DIRECTORY pre-mutation,
// mirroring the file-onto-directory arm; the source tree stays readable and
// the root listing is unchanged, under every root spelling.
test('M863 renaming a directory (or file) onto the root refuses and strands nothing (rev-m863-1r9l P2-1)', () => {
  const { wx } = createWxEnv({});
  const fsm = wx.getFileSystemManager();
  fsm.mkdirSync('mydir');
  fsm.writeFileSync('mydir/f.txt', 'F');
  fsm.mkdirSync('mydir/sub');
  fsm.writeFileSync('mydir/sub/g.txt', 'G');
  const rootBefore = fsm.readdirSync('.');
  for (const dest of ['.', '..', '/', 'wxfile://', './']) {
    assert.throws(() => fsm.renameSync('mydir', dest),
      (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY' && e.message.startsWith('renameSync:fail '),
      `renameSync(mydir, ${dest}) refuses onto the root`);
  }
  // the async face names the same cause
  const seen = { fail: null };
  fsm.rename({ oldPath: 'mydir', newPath: '.', fail: (e) => { seen.fail = e; } });
  assert.equal(seen.fail && seen.fail.errCode, 'WX_SHIM_IS_DIRECTORY', 'async rename onto root refuses');
  // source tree intact and readable under its real keys; nothing stranded
  // at the root (no f.txt/sub leaked into the root listing).
  assert.equal(fsm.readFileSync('mydir/f.txt', 'utf8'), 'F', 'source file still readable');
  assert.equal(fsm.readFileSync('mydir/sub/g.txt', 'utf8'), 'G', 'nested source file still readable');
  assert.equal(fsm.statSync('mydir').isDirectory, true, 'source dir intact');
  assert.equal(fsm.statSync('mydir/sub').isDirectory, true, 'nested source dir intact');
  assert.deepEqual(fsm.readdirSync('.'), rootBefore, 'root listing unchanged');
  assert.deepEqual(fsm.readdirSync('mydir').sort(), ['f.txt', 'sub'], 'source listing unchanged');
  assert.throws(() => fsm.accessSync('f.txt'), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND',
    'no f.txt stranded at the root');
  assert.throws(() => fsm.accessSync('./f.txt'), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND');
  // a FILE rename onto the root refuses identically (already guarded; pinned
  // as the mirror arm so the two source kinds stay symmetric).
  fsm.writeFileSync('note.txt', 'N');
  assert.throws(() => fsm.renameSync('note.txt', '.'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY', 'file rename onto root refuses');
  assert.equal(fsm.readFileSync('note.txt', 'utf8'), 'N', 'file source intact');
  // an ordinary directory rename still works (the refusal is root-only).
  fsm.renameSync('mydir', 'moved');
  assert.equal(fsm.readFileSync('moved/sub/g.txt', 'utf8'), 'G', 'ordinary dir rename unaffected');
});
