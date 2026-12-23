const http = require('http');

// In-memory fake bucket
let store;
const calls = [];
const mockBucket = () => store;
const mockLog = (entry) => calls.push(entry);
jest.mock('ibm-cos-sdk', () => ({
    S3: function () {
        const p = (fn) => ({ promise: () => Promise.resolve().then(fn) });
        return {
            headObject: (a) => p(() => {
                if (!(a.Key in mockBucket())) { const e = new Error('nf'); e.statusCode = 404; throw e; }
                return {};
            }),
            listObjects: (a, cb) => {
                const result = () => ({
                    Contents: Object.keys(mockBucket()).filter(k => k.startsWith(a.Prefix || '')).map(Key => ({ Key })),
                    CommonPrefixes: [],
                    IsTruncated: false
                });
                if (cb) { setImmediate(() => cb(null, result())); return; }
                return p(result);
            },
            copyObject: (a) => p(() => {
                mockLog(['copy', a.Key]);
                const src = decodeURIComponent(a.CopySource).replace(/^\/[^/]+\//, '');
                if (!(src in mockBucket())) { const e = new Error('nf'); e.statusCode = 404; throw e; }
                mockBucket()[a.Key] = mockBucket()[src];
                return {};
            }),
            deleteObject: (a) => p(() => { mockLog(['delete', a.Key]); delete mockBucket()[a.Key]; return {}; })
        };
    }
}));
jest.mock('config', () => ({ get: () => ({ bucketName: 'b' }) }));

const app = require('../index.js');
let server, port;
beforeAll(done => { server = http.createServer(app).listen(0, () => { port = server.address().port; done(); }); });
afterAll(done => { server.close(done); });
beforeEach(() => { calls.length = 0; });

function post(body) {
    return new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const r = http.request({ port, method: 'POST', path: '/', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
            let s = ''; res.on('data', c => s += c); res.on('end', () => {
                let j = JSON.parse(s); if (typeof j === 'string') j = JSON.parse(j); resolve(j);
            });
        });
        r.on('error', reject); r.end(data);
    });
}
const req = (action, items, targetPath, extra) => Object.assign({
    action, path: '/', targetPath, data: items, names: items.map(i => i.name)
}, extra);
const file = (name, filterPath) => ({ name, isFile: true, filterPath: filterPath || '/' });
const folder = (name, filterPath) => ({ name, isFile: false, filterPath: filterPath || '/' });

test('folder with a dot gets (1) before the dot', async () => {
    store = { 'v1.2/a.txt': 1, 'dest/v1.2/x.txt': 1 };
    const r = await post(req('copy', [folder('v1.2')], 'dest', { renameFiles: ['v1.2'] }));
    expect(r.error).toBeNull();
    expect(store['dest/v1.2(1)/a.txt']).toBe(1);
    expect(r.files[0].name).toBe('v1.2(1)');
});

test('file keeps extension rule', async () => {
    store = { 'report.txt': 1, 'dest/report.txt': 1 };
    const r = await post(req('copy', [file('report.txt')], 'dest', { renameFiles: ['report.txt'] }));
    expect(r.files[0].name).toBe('report(1).txt');
});

test('duplicate without confirmation returns fileExists and changes nothing', async () => {
    store = { 'report.txt': 1, 'dest/report.txt': 1 };
    const r = await post(req('copy', [file('report.txt')], 'dest'));
    expect(r.error.fileExists).toEqual(['report.txt']);
    expect(calls).toEqual([]);
});

test('copy into empty target works', async () => {
    store = { 'a/b.txt': 1 };
    const r = await post(req('copy', [folder('a')], 'dest'));
    expect(r.error).toBeNull();
    expect(store['dest/a/b.txt']).toBe(1);
    expect(store['a/b.txt']).toBe(1);
});

test('move into the same folder is rejected before any COS call', async () => {
    store = { 'a.txt': 1 };
    const r = await post(req('move', [file('a.txt')], '/'));
    expect(r.error.message).toBe('The destination folder is the same as the source folder.');
    expect(calls).toEqual([]);
});

test('move folder into a descendant is rejected and nothing is deleted', async () => {
    store = { 'a/b/c.txt': 1 };
    const r = await post(req('move', [folder('a')], 'a/b'));
    expect(r.error.message).toBe('The destination folder is the same as the source folder.');
    expect(calls).toEqual([]);
    expect(store['a/b/c.txt']).toBe(1);
});

test('copy folder into a descendant copies only the snapshot', async () => {
    store = { 'a/x.txt': 1, 'a/b/c.txt': 1 };
    const r = await post(req('copy', [folder('a')], 'a/b'));
    expect(r.error).toBeNull();
    expect(store['a/b/a/x.txt']).toBe(1);
    expect(store['a/b/a/b/c.txt']).toBe(1);
    expect(store['a/b/a/b/a/x.txt']).toBeUndefined();
});

test('move deletes only the source keys after copy', async () => {
    store = { 'a/x.txt': 1 };
    const r = await post(req('move', [folder('a')], 'dest'));
    expect(r.error).toBeNull();
    expect(store).toEqual({ 'dest/a/x.txt': 1 });
});

test('file and folder with the same name need separate confirmations', async () => {
    store = { 'n': 1, 'n/f.txt': 1, 'dest/n': 1, 'dest/n/g.txt': 1 };
    const items = [file('n'), folder('n')];
    const r1 = await post(req('copy', items, 'dest', { renameFiles: ['n'] }));
    expect(r1.error.fileExists).toEqual(['n']);
    expect(store['dest/n(1)']).toBe(1);
});

test('read with empty data does not fail', async () => {
    store = { 'a/x.txt': 1 };
    const r = await post({ action: 'read', path: '/a/', data: [] });
    expect(r.cwd.name).toBe('a');
});

test('partial failure returns an error with completed files', async () => {
    store = { 'a.txt': 1 };
    const r = await post(req('copy', [file('a.txt'), file('missing.txt')], 'dest'));
    expect(r.error.code).toBe('404');
    expect(r.files.map(f => f.name)).toEqual(['a.txt']);
});
