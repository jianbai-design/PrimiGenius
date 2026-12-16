'use strict';
const {Worker} = require('worker_threads');
const http = require('http');
const path=require('path'),crypto=require('crypto'),fs=require('fs');
const {Readable}=require('stream');

function requestBackendJson(port, token, routePath, payload, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify(payload || {});
        const headers = {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body)
        };
        if (token) headers['X-PrimiGenius-Desktop'] = token;
        const req = http.request({
            hostname: '127.0.0.1',
            port: Number(port),
            path: routePath,
            method: 'POST',
            headers
        }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let parsed = null;
                try { parsed = text ? JSON.parse(text) : {}; } catch (_) {}
                resolve({ status: res.statusCode || 0, data: parsed });
            });
        });
        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error('Rust preview request timed out'));
        });
        req.on('error', reject);
        req.write(body);
        req.end();
    });
}

function registerPreviewService(ipcMain, getWindow, options = {}) {
    const sessions=new Map(),sources=new Map(),closing=new Set();
    const getBackendPort = typeof options?.getBackendPort === 'function' ? options.getBackendPort : null;
    const getDesktopToken = typeof options?.getDesktopToken === 'function' ? options.getDesktopToken : null;

    const authorize=event=>{
        if(event.sender!==getWindow()?.webContents || event.senderFrame!==event.sender.mainFrame) throw Error('Preview requires the application window');
    };

    const spawnFallbackWorker = (id, session) => {
        const cacheDir = session.kind === 'archive' ? null : require('./preview-cache').create();
        let worker;
        try {
            worker = new Worker(path.join(__dirname, session.kind === 'archive' ? 'archive-preview-worker.js' : 'file-preview-worker.js'), {
                workerData: { path: session.filePath, kind: session.kind, cacheDir },
                resourceLimits: { maxOldGenerationSizeMb: 256 }
            });
        } catch (error) {
            if (cacheDir) fs.rmSync(cacheDir, { recursive: true, force: true });
            throw error;
        }
        session.mode = 'worker';
        session.worker = worker;
        session.cacheDir = cacheDir;
        worker.on('message', result => {
            const pending = session.pending;
            if (!pending) return;
            session.pending = null;
            clearTimeout(session.timer);
            pending.resolve(result);
        });
        worker.on('error', error => {
            session.pending?.reject(error);
            session.pending = null;
            close(id);
        });
        worker.on('exit', () => close(id));
    };

    const close=id=>{
        const session=sessions.get(id);if(!session)return;
        sessions.delete(id);clearTimeout(session.timer);
        session.closed = true;
        session.owner.removeListener('destroyed',session.onClose);
        session.pending?.reject(Error('Preview closed'));
        let cleanup;
        if (session.mode === 'worker' && session.worker) {
            cleanup = session.worker.terminate().then(()=>session.cacheDir?fs.promises.rm(session.cacheDir,{recursive:true,force:true,maxRetries:4,retryDelay:100}):undefined);
        } else if (session.remoteId && session.backendPort) {
            const token = getDesktopToken ? getDesktopToken() : '';
            cleanup = requestBackendJson(session.backendPort, token, '/preview/close', { id: session.remoteId }, 2000).catch(()=>{});
        } else {
            cleanup = Promise.resolve();
        }
        closing.add(cleanup);cleanup.finally(()=>closing.delete(cleanup)).catch(()=>{});
        return cleanup;
    };

    ipcMain.handle('file-preview-open',(event,filePath,kind)=>{
        authorize(event);
        if(typeof filePath!=='string' || !path.isAbsolute(filePath) || !['text','table','archive'].includes(kind))throw Error('Invalid preview request');
        if(sessions.size>=16)throw Error('Close an existing preview before opening more files');
        const id=crypto.randomUUID();
        const port = getBackendPort ? getBackendPort() : null;
        const session = {
            filePath, kind, owner: event.sender, onClose: () => close(id),
            mode: port ? 'rust-pending' : 'worker',
            backendPort: port, remoteId: null, worker: null, cacheDir: null, closed: false
        };
        sessions.set(id,session);event.sender.once('destroyed',session.onClose);

        if (port) {
            const token = getDesktopToken ? getDesktopToken() : '';
            session.initPromise = requestBackendJson(port, token, '/preview/open', { path: filePath, kind }, 3000)
                .then(res => {
                    if (session.closed) {
                        if (res?.data?.id) requestBackendJson(port, token, '/preview/close', { id: res.data.id }, 1500).catch(()=>{});
                        return;
                    }
                    if (res.status === 200 && res.data?.status === 'success' && res.data?.id) {
                        session.mode = 'rust';
                        session.remoteId = res.data.id;
                        return;
                    }
                    spawnFallbackWorker(id, session);
                })
                .catch(() => {
                    if (!session.closed) spawnFallbackWorker(id, session);
                });
        } else {
            try {
                spawnFallbackWorker(id, session);
            } catch (err) {
                sessions.delete(id);
                event.sender.removeListener('destroyed', session.onClose);
                throw err;
            }
        }
        return id;
    });

    ipcMain.handle('file-preview-page',async (event,id,page)=>{
        authorize(event);const session=sessions.get(id);
        if(!session || session.owner!==event.sender)throw Error('Preview closed');
        if(session.pending)throw Error('Preview request already in progress');
        if (session.initPromise) {
            await session.initPromise;
            if (session.closed || !sessions.has(id)) throw Error('Preview closed');
        }
        if (session.mode === 'rust' && session.remoteId) {
            const token = getDesktopToken ? getDesktopToken() : '';
            return new Promise((resolve, reject) => {
                session.pending = { resolve, reject };
                session.timer = setTimeout(() => close(id), 30000);
                requestBackendJson(session.backendPort, token, '/preview/page', { id: session.remoteId, page }, 29000)
                    .then(res => {
                        const pending = session.pending;
                        if (!pending) return;
                        session.pending = null;
                        clearTimeout(session.timer);
                        const data = res.data || { error: 'Empty response from preview engine' };
                        if (typeof data.bytesBase64 === 'string') {
                            data.bytes = Buffer.from(data.bytesBase64, 'base64');
                            delete data.bytesBase64;
                        }
                        pending.resolve(data);
                    })
                    .catch(err => {
                        const pending = session.pending;
                        if (!pending) return;
                        session.pending = null;
                        clearTimeout(session.timer);
                        pending.reject(err);
                    });
            });
        }
        return new Promise((resolve,reject)=>{
            session.pending={resolve,reject};session.timer=setTimeout(()=>close(id),30000);
            session.worker.postMessage({page});
        });
    });

    ipcMain.handle('file-preview-search', async (event, id, query, opts = {}) => {
        authorize(event);
        const session = sessions.get(id);
        if (!session || session.owner !== event.sender) throw Error('Preview closed');
        if (session.initPromise) {
            await session.initPromise;
            if (session.closed || !sessions.has(id)) throw Error('Preview closed');
        }
        if (session.mode !== 'rust' || !session.remoteId) {
            return { status: 'unsupported', matches: [] };
        }
        const token = getDesktopToken ? getDesktopToken() : '';
        const res = await requestBackendJson(session.backendPort, token, '/preview/search', {
            id: session.remoteId,
            query,
            caseSensitive: opts?.caseSensitive !== false,
            regex: Boolean(opts?.regex),
            maxMatches: opts?.maxMatches || 100
        }, 15000);
        return res.data || { status: 'error', matches: [] };
    });

    ipcMain.handle('file-preview-close',(event,id)=>{authorize(event);if(sessions.get(id)?.owner===event.sender)return close(id);});
    ipcMain.handle('file-preview-source-open',(event,filePath)=>{
        authorize(event);if(typeof filePath!=='string'||!path.isAbsolute(filePath))throw Error('Invalid preview file');
        const stat=fs.statSync(filePath);if(!stat.isFile())throw Error('Invalid preview file');
        if(sources.size>=256)throw Error('Too many preview sources');
        const id=crypto.randomUUID(),onClose=()=>release(id);sources.set(id,{path:filePath,owner:event.sender,onClose,streams:new Set()});event.sender.once('destroyed',onClose);
        return {id,name:path.basename(filePath),size:stat.size,url:`pg-preview://${id}/${encodeURIComponent(path.basename(filePath))}`};
    });
    function release(id){const source=sources.get(id);if(source){source.owner.removeListener('destroyed',source.onClose);sources.delete(id);for(const stream of source.streams)stream.destroy();}}
    ipcMain.handle('file-preview-source-close',(event,id)=>{authorize(event);if(sources.get(id)?.owner===event.sender)release(id);});
    async function serve(request){
        const source=sources.get(new URL(request.url).hostname);
        const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Range','Access-Control-Expose-Headers':'Content-Range,Accept-Ranges,Content-Length','Cache-Control':'no-store','Accept-Ranges':'bytes'};
        if(!source)return new Response('Preview closed',{status:404,headers});
        if(request.method==='OPTIONS')return new Response(null,{status:204,headers});
        if(!['GET','HEAD'].includes(request.method))return new Response(null,{status:405,headers});
        try{
            const size=(await fs.promises.stat(source.path)).size,range=request.headers.get('range');
            let start=0,end=size-1,status=200;
            if(range){const match=/^bytes=(\d*)-(\d*)$/.exec(range);if(!match)return new Response(null,{status:416,headers});
                start=match[1]?Number(match[1]):Math.max(0,size-Number(match[2]));end=match[1]&&match[2]?Math.min(Number(match[2]),size-1):size-1;
                if(!Number.isSafeInteger(start)||start<0||start>end||start>=size)return new Response(null,{status:416,headers:{...headers,'Content-Range':`bytes */${size}`}});
                status=206;headers['Content-Range']=`bytes ${start}-${end}/${size}`;
            }
            headers['Content-Length']=String(Math.max(0,end-start+1));headers['Content-Type']='application/octet-stream';
            let body=null;
            if(request.method!=='HEAD'&&size){const stream=fs.createReadStream(source.path,{start,end});source.streams.add(stream);stream.once('close',()=>source.streams.delete(stream));body=Readable.toWeb(stream);}
            return new Response(body,{status,headers});
        }catch(_){return new Response('File unavailable',{status:404,headers});}
    }
    return {closeAll:()=>{for(const id of sources.keys())release(id);for(const id of sessions.keys())close(id);return Promise.all([...closing]);},activeCount:()=>sessions.size,installProtocol:protocol=>protocol.handle('pg-preview',serve),serve};
}
module.exports={registerPreviewService};
