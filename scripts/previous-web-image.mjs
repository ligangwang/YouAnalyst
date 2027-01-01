import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

/** Pin the serving predecessor by digest, never a mutable image tag. */
export function previousWebImages({service,project,region,command=args=>execFileSync('gcloud',args,{encoding:'utf8'})}){
 const scope=['--project',project,'--region',region];
 const state=JSON.parse(command(['run','services','describe',service,...scope,'--format=json(status.traffic)']));
 const serving=(state.status?.traffic??[]).filter(row=>row.percent>0);
 assert(serving.length===1&&serving[0].percent===100,'Asset retention requires one stable serving revision');
 const revisionFields='--format=json(metadata.name,metadata.creationTimestamp,status.imageDigest)';
 const revision=JSON.parse(command(['run','revisions','describe',serving[0].revisionName,...scope,revisionFields]));
 assert(revision.metadata?.creationTimestamp,'Serving revision creation time is required');
 const digest=revision=>{
  const image=revision.status?.imageDigest;
  assert(typeof image==='string'&&/^[a-z0-9.-]+\/[A-Za-z0-9_./-]+@sha256:[a-f0-9]{64}$/.test(image),'Serving revision must expose an immutable image digest');
  return image;
 };
 // Bootstrap pages still open from the last rollout, before cumulative retention
 // existed. Later releases already inherit that history through the serving image.
 const retained=new Set(state.status.traffic.filter(row=>row.tag?.startsWith('retain-')).map(row=>row.revisionName));
 // Exclude container specs and environment values from the revision history.
 // Full revision records can exceed the child-process output buffer.
 const revisions=JSON.parse(command(['run','revisions','list','--service',service,...scope,revisionFields]));
 const older=revisions.filter(row=>retained.has(row.metadata.name)&&row.metadata.creationTimestamp<revision.metadata.creationTimestamp)
  .sort((a,b)=>b.metadata.creationTimestamp.localeCompare(a.metadata.creationTimestamp))[0];
 const previous=digest(revision);
 if(!older)return {previous,retained:'empty-assets'};
 const retainedImage=digest(older);
 try{
  command(['artifacts','docker','images','describe',retainedImage,'--project',project,'--format=value(image_summary.digest)']);
 }catch(error){
  if(!/Image not found\./i.test(String(error.stderr??'')))throw error;
  // A serving image that already copied this predecessor carries its assets
  // forward even if Artifact Registry has since removed the predecessor image.
  const previousDigest=previous.split('@')[1];
  const builds=JSON.parse(command(['builds','list','--project',project,
   `--filter=results.images.digest=${previousDigest} AND status=SUCCESS`,'--limit=5',
   '--format=json(results.images,substitutions._DOCKERFILE,substitutions._PREVIOUS_WEB_IMAGE,substitutions._RETAINED_WEB_IMAGE,substitutions._BOOTSTRAP_WEB_IMAGE)']));
  const inherited=builds.some(build=>{
   const inputs=build.substitutions;
   return build.results?.images?.some(image=>image.digest===previousDigest)
    && ['Dockerfile','Dockerfile.release'].includes(inputs?._DOCKERFILE)
    && [inputs._PREVIOUS_WEB_IMAGE,inputs._RETAINED_WEB_IMAGE,inputs._BOOTSTRAP_WEB_IMAGE].includes(retainedImage);
  });
  if(!inherited)throw error;
  return {previous,retained:'empty-assets'};
 }
 return {previous,retained:retainedImage};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const images=previousWebImages({project:process.argv[2],region:process.argv[3],service:process.argv[4]});
 console.log(`${images.previous} ${images.retained}`);
}
