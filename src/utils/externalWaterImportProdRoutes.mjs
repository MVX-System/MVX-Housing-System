/** PR-10K PROD R8 — all routes disabled unless production-specific vars are explicitly set. */
import {isAuthorizedProdImportHost,handleExternalPreview} from './externalWaterImportServer.mjs';
import {handleExternalPrepare} from './externalWaterImportPrepareRoute.mjs';
import {handleExternalAdminReview} from './externalWaterImportAdminReviewRoute.mjs';
import {handleExternalWaterImportCommit} from './externalWaterImportCommitRoute.mjs';

export const PROD_IMPORT_ROUTE_TABLE=Object.freeze([
  ['preview','EXTERNAL_WATER_IMPORT_PROD_PREVIEW_ENABLED',handleExternalPreview],
  ['prepare','EXTERNAL_WATER_IMPORT_PROD_PREPARE_ENABLED',handleExternalPrepare],
  ['review','EXTERNAL_WATER_IMPORT_PROD_PREPARE_ENABLED',handleExternalAdminReview],
  ['commit','EXTERNAL_WATER_IMPORT_PROD_COMMIT_ENABLED',handleExternalWaterImportCommit]
]);
export function productionImportPermission(ctx,operation){
  if(!isAuthorizedProdImportHost(ctx))return false;
  const flags=ctx.env;
  if(flags.EXTERNAL_WATER_IMPORT_PROD_PREVIEW_ENABLED!=='true')return false;
  if(operation==='preview')return true;
  if(flags.EXTERNAL_WATER_IMPORT_PROD_PREPARE_ENABLED!=='true')return false;
  if(operation==='prepare'||operation==='review')return true;
  return operation==='commit' && flags.EXTERNAL_WATER_IMPORT_PROD_COMMIT_ENABLED==='true' &&
    flags.EXTERNAL_WATER_IMPORT_COMMIT_ENABLED==='true';
}
export function registerProdExternalImportRoutes({Router,Auth}){
  for(const [operation,flag,handle] of PROD_IMPORT_ROUTE_TABLE){
    Router.register('POST',`/api/admin/external-water-import/${operation}`,async ctx=>{
      if(!productionImportPermission(ctx,operation))
        return {ok:false,error:'prod_import_disabled',writeAuthorized:false};
      return handle(ctx,Auth);
    });
  }
}
