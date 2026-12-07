import { Navigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useFacility } from '../context/FacilityContext';
import { useMode } from '../context/ModeContext';
import { canPreviewFinance } from './financeAccess.mjs';
import FinancePreviewPage from '../pages/FinancePreviewPage';
export function useFinancePreviewAccess() {
  const {me, token, loading} = useAuth();
  const {environment, loading: facilityLoading} = useFacility();
  const {mode} = useMode();
  return !loading && canPreviewFinance({environment, facilityLoading, mode, roles:me?.roles, user:me?.user, token});
}
export default function FinanceRoute() {
  const allowed = useFinancePreviewAccess();
  return allowed ? <FinancePreviewPage/> : <Navigate to="/" replace/>;
}
