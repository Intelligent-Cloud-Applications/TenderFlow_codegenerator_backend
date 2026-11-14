import { inferIssueType, normalizeIssueType, validateIssueTypeFields, isSuperAdminRole } from '../modules/inventory/issue-type';

describe('issue type', () => {
  it('normalizes aliases', () => {
    expect(normalizeIssueType('Work Order')).toBe('work_order');
    expect(normalizeIssueType('REQ')).toBe('requisition');
    expect(normalizeIssueType('Manual')).toBe('manual');
  });

  it('infers historical records without issue_type', () => {
    expect(inferIssueType({ requisition_no: 'REQ-1' })).toBe('requisition');
    expect(inferIssueType({ work_order_number: 'WO/01' })).toBe('work_order');
    expect(inferIssueType({})).toBe('manual');
  });

  it('requires purpose, issued to, and authorised by for manual', () => {
    expect(validateIssueTypeFields({ issue_type: 'manual' })).toMatch(/Purpose/);
    expect(validateIssueTypeFields({
      issue_type: 'manual',
      purpose: 'Site use',
      issued_to: 'Ramesh',
      authorised_by: 'PM',
    })).toBeNull();
  });

  it('recognizes superadmin', () => {
    expect(isSuperAdminRole('superadmin')).toBe(true);
    expect(isSuperAdminRole('super_admin')).toBe(true);
    expect(isSuperAdminRole('admin')).toBe(false);
  });
});
