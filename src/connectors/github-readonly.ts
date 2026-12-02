import { ConnectorRegistry, type ConnectorCapability } from './connector-registry';

/** Implementations must obtain short-lived installation tokens from a secure vault. */
export interface GithubInstallationCredentials {
  tokenFor(ownerId: string, connectionId: string, installationId: string, repo: string, capability: ConnectorCapability, boundary?: {branch?:string; path?:string}): Promise<string>;
  // Dedicated one-repository PR-ready token; requires BOTH pulls:write and contents:write grants.
  // Implementations may omit it; callers must fail closed rather than downgrade to a generic token.
  tokenForReady?(ownerId: string, connectionId: string, installationId: string, repo: string, branch: string): Promise<string>;
}
export type GithubHttp = (url: string, init: RequestInit) => Promise<Response>;
export class GithubReadonlyConnector {
  constructor(
    private readonly registry: ConnectorRegistry,
    private readonly credentials: GithubInstallationCredentials,
    private readonly http: GithubHttp = fetch,
  ) {}
  private async request(ownerId: string, connectionId: string, repo: string, suffix: string, capability: ConnectorCapability = 'ci:read', boundary?: {branch?:string; path?:string}) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.includes('..')) throw new Error('GITHUB_REPOSITORY_INVALID');
    const connection = await this.registry.requireResource(ownerId, connectionId, capability, {kind: 'repository', id: repo, ...boundary});
    if (connection.provider !== 'github' || !connection.installationId) throw new Error('GITHUB_INSTALLATION_REQUIRED');
    const token = await this.credentials.tokenFor(ownerId, connectionId, connection.installationId, repo, capability, boundary);
    if (!token) throw new Error('GITHUB_CREDENTIAL_UNAVAILABLE');
    const response = await this.http('https://api.github.com/repos/' + repo + suffix, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(response.status === 404 ? 'GITHUB_NOT_FOUND' : 'GITHUB_API_FAILED');
    const body=await response.text();
    if(body.length>250000)throw new Error('GITHUB_RESPONSE_TOO_LARGE');
    try{return JSON.parse(body);}catch{throw new Error('GITHUB_RESPONSE_INVALID');}
  }
  /** Safe GitHub REST reads with explicit per-repo token scopes; no CLI. */
  async repository(ownerId:string,connectionId:string,repo:string) {
    const body=await this.request(ownerId,connectionId,repo,'','repository:metadata');
    return {fullName:body.full_name,private:body.private,
      defaultBranch:body.default_branch,archived:body.archived,description:body.description,
      htmlUrl:body.html_url,updatedAt:body.updated_at};
  }
  async issues(ownerId:string,connectionId:string,repo:string) {
    const body=await this.request(ownerId,connectionId,repo,'/issues?state=open&per_page=30','issues:read');
    if(!Array.isArray(body))throw new Error('GITHUB_RESPONSE_INVALID');
    return body.filter(x=>!x.pull_request).slice(0,30).map(x=>({
      number:x.number,title:x.title,state:x.state,url:x.html_url,
      updatedAt:x.updated_at,labels:Array.isArray(x.labels)?x.labels.slice(0,10).map((l:any)=>l.name):[],
    }));
  }
  async pullRequests(ownerId:string,connectionId:string,repo:string) {
    // PR objects are verbose; retry smaller bounded pages if GitHub exceeds
    // the connector's safe response ceiling. Never increase that ceiling.
    for(const perPage of [10,5,2,1]) {
      let body:any;
      try {
        body=await this.request(ownerId,connectionId,repo,
          '/pulls?state=open&per_page='+perPage,'pulls:read');
      }catch(error) {
        if(error instanceof Error && error.message==='GITHUB_RESPONSE_TOO_LARGE' &&
           perPage>1)continue;
        throw error;
      }
      if(!Array.isArray(body))throw new Error('GITHUB_RESPONSE_INVALID');
      return body.slice(0,perPage).map(x=>({
        number:x.number,title:typeof x.title==='string'?x.title.slice(0,200):'',
        state:x.state,draft:x.draft,url:x.html_url,
        base:x.base?.ref,head:x.head?.ref,updatedAt:x.updated_at,
      }));
    }
    throw new Error('GITHUB_RESPONSE_TOO_LARGE');
  }
  async fileText(ownerId:string,connectionId:string,repo:string,path:string,ref:string) {
    if(!path||path.length>600||path.startsWith('/')||path.includes('\\')||
       path.split('/').some(x=>!x||x==='.'||x==='..')||/[?#\x00-\x1f]/.test(path)) {
       throw new Error('GITHUB_PATH_INVALID');
    }
    if(!ref||ref.length>120||!/^[A-Za-z0-9_./-]+$/.test(ref)||
       ref.includes('..')||ref.startsWith('-'))throw new Error('GITHUB_BRANCH_INVALID');
    const safePath=path.split('/').map(encodeURIComponent).join('/');
    const body=await this.request(ownerId,connectionId,repo,
      '/contents/'+safePath+'?ref='+encodeURIComponent(ref),'resources:read', {path,branch:ref});
    if(body.type!=='file'||typeof body.size!=='number'||body.size>65536||
       body.encoding!=='base64'||typeof body.content!=='string') {
       throw new Error('GITHUB_FILE_UNSUPPORTED_OR_TOO_LARGE');
    }
    const decoded=Buffer.from(body.content.replace(/\s/g,''),'base64');
    if(decoded.length>65536||decoded.includes(0))throw new Error('GITHUB_FILE_NOT_TEXT');
    return {path:body.path,sha:body.sha,size:decoded.length,text:decoded.toString('utf8')};
  }

  /** Read-only branch metadata. A branch-scoped rule cannot enumerate every branch. */
  async branches(ownerId:string,connectionId:string,repo:string) {
    const body=await this.request(ownerId,connectionId,repo,
      '/branches?per_page=30','resources:read');
    if(!Array.isArray(body))throw new Error('GITHUB_RESPONSE_INVALID');
    return body.slice(0,30).map(x=>({
      name:x.name,protected:x.protected,sha:x.commit?.sha,
    }));
  }

  async commits(ownerId:string,connectionId:string,repo:string,branch:string) {
    if(typeof branch!=='string'||!branch||branch.length>120||
      !/^[A-Za-z0-9_./-]+$/.test(branch)||branch.includes('..')||branch.startsWith('-')||
      branch.startsWith('/'))throw new Error('GITHUB_BRANCH_INVALID');
    const body=await this.request(ownerId,connectionId,repo,
      '/commits?per_page=25&sha='+encodeURIComponent(branch),
      'resources:read',{branch});
    if(!Array.isArray(body))throw new Error('GITHUB_RESPONSE_INVALID');
    return body.slice(0,25).map(x=>({
      sha:x.sha,summary:typeof x.commit?.message==='string'?
        x.commit.message.slice(0,300).split('\n')[0]:undefined,
      date:x.commit?.committer?.date,url:x.html_url,
    }));
  }

  async releases(ownerId:string,connectionId:string,repo:string) {
    const body=await this.request(ownerId,connectionId,repo,
      '/releases?per_page=25','releases:read');
    if(!Array.isArray(body))throw new Error('GITHUB_RESPONSE_INVALID');
    return body.slice(0,25).map(x=>({
      id:x.id,name:typeof x.name==='string'?x.name.slice(0,160):undefined,
      tag:x.tag_name,draft:x.draft,prerelease:x.prerelease,
      publishedAt:x.published_at,url:x.html_url,
    }));
  }

  /** Inspect repo-scoped rulesets. Requires verified GitHub Administration: read. */
  async rulesets(ownerId:string,connectionId:string,repo:string) {
    const body=await this.request(ownerId,connectionId,repo,
      '/rulesets?includes_parents=true&per_page=100','github:protection:read');
    if(!Array.isArray(body)) throw new Error('GITHUB_RESPONSE_INVALID');
    if(body.length>100) throw new Error('GITHUB_RESPONSE_TOO_LARGE');
    return body.map((x:any)=>({
      id:x.id,name:x.name,enforcement:x.enforcement,target:x.target,sourceType:x.source_type,
    }));
  }

  /** Resolve exact rule definition; never accepts an arbitrary URL/path. */
  async ruleset(ownerId:string,connectionId:string,repo:string,rulesetId:number) {
    if(!Number.isSafeInteger(rulesetId)||rulesetId<1) throw new Error('GITHUB_RULESET_INVALID');
    const body=await this.request(ownerId,connectionId,repo,
      '/rulesets/'+rulesetId,'github:protection:read');
    if(!body||typeof body!=='object'||body.id!==rulesetId)
      throw new Error('GITHUB_RESPONSE_INVALID');
    return {id:body.id,name:body.name,enforcement:body.enforcement,target:body.target,
      conditions:body.conditions,bypassActors:body.bypass_actors,rules:body.rules,
      createdAt:body.created_at,updatedAt:body.updated_at};
  }

  /** 404 means no classic branch protection; 403 is an authorization failure. */
  async classicProtection(ownerId:string,connectionId:string,repo:string,branch:string) {
    if(!/^[A-Za-z0-9_.\/-]{1,120}$/.test(branch)||branch.includes('..')||
       branch.startsWith('/')||branch.startsWith('-'))
      throw new Error('GITHUB_BRANCH_INVALID');
    try {
      const body=await this.request(ownerId,connectionId,repo,
        '/branches/'+branch.split('/').map(encodeURIComponent).join('/')+'/protection',
        'github:protection:read');
      return {branch,protected:true,requiredStatusChecks:body.required_status_checks,
        requiredPullRequestReviews:body.required_pull_request_reviews,
        enforceAdmins:body.enforce_admins,allowForcePushes:body.allow_force_pushes,
        allowDeletions:body.allow_deletions,requiredConversationResolution:body.required_conversation_resolution};
    } catch(error) {
      if(error instanceof Error&&error.message==='GITHUB_NOT_FOUND')return {branch,protected:false};
      throw error;
    }
  }

  async workflows(ownerId: string, connectionId: string, repo: string) {
    return this.request(ownerId, connectionId, repo, '/actions/workflows?per_page=30');
  }
  async runs(ownerId: string, connectionId: string, repo: string, branch = 'master') {
    if (!/^[A-Za-z0-9_./-]{1,120}$/.test(branch) || branch.includes('..')) throw new Error('GITHUB_BRANCH_INVALID');
    return this.request(ownerId, connectionId, repo, '/actions/runs?per_page=30&branch=' + encodeURIComponent(branch),'ci:read',{branch});
  }
  async jobs(ownerId: string, connectionId: string, repo: string, runId: number) {
    if (!Number.isSafeInteger(runId) || runId < 1) throw new Error('GITHUB_RUN_INVALID');
    return this.request(ownerId, connectionId, repo, '/actions/runs/' + runId + '/jobs?per_page=100');
  }

  private validRef(ref:string) {
    if(!/^[A-Za-z0-9_./-]{1,120}$/.test(ref)||ref.includes('..')||
       ref.startsWith('-')||ref.startsWith('/')) throw new Error('GITHUB_BRANCH_INVALID');
  }
  private validPage(page:number) {
    if(!Number.isSafeInteger(page)||page<1||page>100)throw new Error('GITHUB_PAGE_INVALID');
  }
  private validNumber(value:number) {
    if(!Number.isSafeInteger(value)||value<1)throw new Error('GITHUB_ID_INVALID');
  }

  /** Branch-scoped tree; path-restricted grants cannot enumerate an entire tree. */
  async tree(ownerId:string,connectionId:string,repo:string,ref:string,recursive=false) {
    this.validRef(ref);
    const body=await this.request(ownerId,connectionId,repo,
      '/git/trees/'+encodeURIComponent(ref)+(recursive?'?recursive=1':''),
      'resources:read',{branch:ref});
    if(!Array.isArray(body.tree)||typeof body.truncated!=='boolean')throw new Error('GITHUB_RESPONSE_INVALID');
    return {sha:body.sha,truncated:body.truncated||body.tree.length>1000,
      entries:body.tree.slice(0,1000).map((x:any)=>({path:x.path,type:x.type,mode:x.mode,sha:x.sha,size:x.size}))};
  }

  /** Explicit candidate paths only; all file reads independently check branch and path grants. */
  async searchFiles(ownerId:string,connectionId:string,repo:string,ref:string,paths:string[],query:string) {
    this.validRef(ref);
    if(!Array.isArray(paths)||!paths.length||paths.length>8||new Set(paths).size!==paths.length||
       typeof query!=='string'||!query.trim()||query.length>200)throw new Error('GITHUB_SEARCH_INVALID');
    // Preauthorize every path before issuing any provider request.
    for(const path of paths){
      if(!path||path.length>600||path.startsWith('/')||path.includes('\\')||
         path.split('/').some(x=>!x||x==='.'||x==='..')||/[?#\x00-\x1f]/.test(path))
        throw new Error('GITHUB_PATH_INVALID');
      await this.registry.requireResource(ownerId,connectionId,'resources:read',{kind:'repository',id:repo,path,branch:ref});
    }
    const matches:{path:string;line:number;text:string}[]=[];
    const skipped:{path:string;reason:string}[]=[];
    let truncated=false;
    for(const path of paths){
      try{
        const file=await this.fileText(ownerId,connectionId,repo,path,ref);
        const lines=file.text.split('\n');
        for(let i=0;i<lines.length;i++){
          if(!lines[i].toLowerCase().includes(query.toLowerCase()))continue;
          if(matches.length>=100){truncated=true;break;}
          const at=lines[i].toLowerCase().indexOf(query.toLowerCase());
          matches.push({path,line:i+1,text:lines[i].slice(Math.max(0,at-100),at+query.length+100)});
        }
      }catch(error){
        if(error instanceof Error&&['GITHUB_FILE_UNSUPPORTED_OR_TOO_LARGE','GITHUB_FILE_NOT_TEXT','GITHUB_NOT_FOUND'].includes(error.message)){
          skipped.push({path,reason:error.message});continue;
        }
        throw error;
      }
    }
    return {matches,skipped,truncated,scope:'explicit-candidate-paths'};
  }

  /** PR-wide data requires unrestricted repository pulls:read, not a path/branch grant. */
  async pullFiles(ownerId:string,connectionId:string,repo:string,number:number,page=1) {
    this.validNumber(number);this.validPage(page);
    const body=await this.request(ownerId,connectionId,repo,
      '/pulls/'+number+'/files?per_page=10&page='+page,'pulls:read');
    if(!Array.isArray(body))throw new Error('GITHUB_RESPONSE_INVALID');
    return {page,mayHaveMore:body.length===10,files:body.map((x:any)=>({
      filename:x.filename,previousFilename:x.previous_filename,status:x.status,
      additions:x.additions,deletions:x.deletions,sha:x.sha,
      patch:typeof x.patch==='string'?x.patch.slice(0,12000):undefined,
      patchTruncated:typeof x.patch==='string'&&x.patch.length>12000,
      patchAvailable:typeof x.patch==='string',
    }))};
  }

  async pullDiscussion(ownerId:string,connectionId:string,repo:string,number:number,
    kind:'reviews'|'comments'|'conversation',page=1) {
    this.validNumber(number);this.validPage(page);
    if(!['reviews','comments','conversation'].includes(kind))throw new Error('GITHUB_DISCUSSION_INVALID');
    const endpoint=kind==='conversation'?'/issues/'+number+'/comments':'/pulls/'+number+'/'+kind;
    // Issue conversation comments require issues:read in addition to pulls:read.
    await this.registry.requireResource(ownerId,connectionId,'pulls:read',{kind:'repository',id:repo});
    const body=await this.request(ownerId,connectionId,repo,
      endpoint+'?per_page=10&page='+page,kind==='conversation'?'issues:read':'pulls:read');
    if(!Array.isArray(body))throw new Error('GITHUB_RESPONSE_INVALID');
    return {page,mayHaveMore:body.length===10,items:body.map((x:any)=>({
      id:x.id,author:x.user?.login,state:x.state,path:x.path,line:x.line,
      body:typeof x.body==='string'?x.body.slice(0,4000):undefined,
      bodyTruncated:typeof x.body==='string'&&x.body.length>4000,url:x.html_url,
    }))};
  }

  /** Read a bounded line range of larger source files, without exposing other paths. */
  async fileRange(ownerId:string,connectionId:string,repo:string,path:string,ref:string,startLine:number,lineCount:number) {
    this.validRef(ref);
    if(!path||path.length>600||path.startsWith('/')||path.includes('\\')||
       path.split('/').some(x=>!x||x==='.'||x==='..')||/[?#\x00-\x1f]/.test(path))
      throw new Error('GITHUB_PATH_INVALID');
    if(!Number.isSafeInteger(startLine)||startLine<1||startLine>200000||
       !Number.isSafeInteger(lineCount)||lineCount<1||lineCount>500)
      throw new Error('GITHUB_LINE_RANGE_INVALID');
    const body=await this.request(ownerId,connectionId,repo,
      '/contents/'+path.split('/').map(encodeURIComponent).join('/')+'?ref='+encodeURIComponent(ref),
      'resources:read',{path,branch:ref});
    if(body.type!=='file'||body.encoding!=='base64'||typeof body.content!=='string'||
       !Number.isSafeInteger(body.size)||body.size<0||body.size>163840)
      throw new Error('GITHUB_FILE_UNSUPPORTED_OR_TOO_LARGE');
    const bytes=Buffer.from(body.content.replace(/\s/g,''),'base64');
    if(bytes.length!==body.size||bytes.includes(0))throw new Error('GITHUB_FILE_NOT_TEXT');
    const lines=bytes.toString('utf8').split('\n');
    const selected=lines.slice(startLine-1,startLine-1+lineCount);
    let text='',returned=0;
    for(const line of selected){
      const next=text+(returned?'\n':'')+line;
      if(Buffer.byteLength(next,'utf8')>32768)break;
      text=next;returned++;
    }
    if(!returned&&selected.length)throw new Error('GITHUB_LINE_TOO_LARGE');
    return {path:body.path,sha:body.sha,size:bytes.length,totalLines:lines.length,startLine,
      returnedLines:returned,text,nextLine:startLine-1+returned<lines.length?startLine+returned:null};
  }

  /** Only fixed Actions endpoints and one provider-issued HTTPS redirect.
   * The GitHub token is never forwarded to the download host.
   */
  private async downloadAction(ownerId:string,connectionId:string,repo:string,suffix:string,tail:boolean) {
    if(!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)||repo.includes('..'))
      throw new Error('GITHUB_REPOSITORY_INVALID');
    if(!/^\/actions\/(?:jobs\/[1-9]\d*\/logs|artifacts\/[1-9]\d*\/zip)$/.test(suffix))
      throw new Error('GITHUB_DOWNLOAD_PATH_INVALID');
    const c=await this.registry.requireResource(ownerId,connectionId,'ci:read',{kind:'repository',id:repo});
    if(c.provider!=='github'||!c.installationId)throw new Error('GITHUB_INSTALLATION_REQUIRED');
    const token=await this.credentials.tokenFor(ownerId,connectionId,c.installationId,repo,'ci:read');
    if(!token)throw new Error('GITHUB_CREDENTIAL_UNAVAILABLE');
    let response:Response;
    try{
      response=await this.http('https://api.github.com/repos/'+repo+suffix,{
        method:'GET',headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json',
          'X-GitHub-Api-Version':'2022-11-28'},redirect:'manual',signal:AbortSignal.timeout(10000),
      });
      if(response.status===302||response.status===307){
        const location=response.headers.get('location');
        if(!location)throw new Error('GITHUB_DOWNLOAD_REDIRECT_INVALID');
        const url=new URL(location);
        if(url.protocol!=='https:'||url.username||url.password||url.port||
           !/(?:\.blob\.core\.windows\.net|\.actions\.githubusercontent\.com|\.githubusercontent\.com)$/.test(url.hostname))
          throw new Error('GITHUB_DOWNLOAD_REDIRECT_INVALID');
        response=await this.http(url.href,{method:'GET',headers:tail?{Range:'bytes=-49152'}:{},
          redirect:'error',signal:AbortSignal.timeout(10000)});
      }
    }catch(error){
      if(error instanceof Error&&error.message==='GITHUB_DOWNLOAD_REDIRECT_INVALID')throw error;
      throw new Error('GITHUB_DOWNLOAD_FAILED');
    }
    if(!response.ok||!response.body)throw new Error('GITHUB_DOWNLOAD_FAILED');
    const limit=49152,reader=response.body.getReader(),chunks:Buffer[]=[];
    let size=0,truncated=false;
    try{
      while(true){
        const item=await reader.read();
        if(item.done)break;
        const chunk=Buffer.from(item.value);
        if(size+chunk.length>limit){
          chunks.push(chunk.subarray(0,limit-size));size=limit;truncated=true;
          await reader.cancel();break;
        }
        chunks.push(chunk);size+=chunk.length;
      }
    }catch{throw new Error('GITHUB_DOWNLOAD_FAILED');}
    finally{reader.releaseLock();}
    return {bytes:Buffer.concat(chunks,size),truncated,partialResponse:response.status===206};
  }

  async jobLogs(ownerId:string,connectionId:string,repo:string,jobId:number) {
    this.validNumber(jobId);
    const r=await this.downloadAction(ownerId,connectionId,repo,'/actions/jobs/'+jobId+'/logs',true);
    if(r.bytes.includes(0))throw new Error('GITHUB_LOG_NOT_TEXT');
    return {jobId,text:r.bytes.toString('utf8'),truncated:r.truncated||r.partialResponse,
      range:r.partialResponse?'provider-tail':'prefix'};
  }

  /** Small complete artifacts only; never return a partial binary or a signed URL. */
  async artifactDownload(ownerId:string,connectionId:string,repo:string,artifactId:number) {
    this.validNumber(artifactId);
    const r=await this.downloadAction(ownerId,connectionId,repo,'/actions/artifacts/'+artifactId+'/zip',false);
    if(r.truncated||r.partialResponse)throw new Error('GITHUB_ARTIFACT_TOO_LARGE');
    if(r.bytes.length<4||r.bytes[0]!==80||r.bytes[1]!==75)throw new Error('GITHUB_ARTIFACT_FORMAT_INVALID');
    return {artifactId,encoding:'base64',format:'zip',size:r.bytes.length,content:r.bytes.toString('base64')};
  }

  /** Metadata only: no signed download URLs or cross-host redirects are returned. */
  async artifacts(ownerId:string,connectionId:string,repo:string,runId:number,page=1) {
    this.validNumber(runId);this.validPage(page);
    const body=await this.request(ownerId,connectionId,repo,
      '/actions/runs/'+runId+'/artifacts?per_page=25&page='+page,'ci:read');
    if(!Array.isArray(body.artifacts))throw new Error('GITHUB_RESPONSE_INVALID');
    return {page,total:body.total_count,artifacts:body.artifacts.map((x:any)=>({
      id:x.id,name:x.name,size:x.size_in_bytes,expired:x.expired,expiresAt:x.expires_at,digest:x.digest,
    }))};
  }
}
