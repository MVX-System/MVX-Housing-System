export function canPreviewFinance({environment, facilityLoading, mode, roles, user, token}) {
  return environment === 'test' && !facilityLoading && mode === 'admin' &&
    Array.isArray(roles) && roles.includes('admin') && !!user && !!token &&
    Number(user.must_change_password) !== 1;
}
