export const EXPENSES_TABLE = process.env.STAGE === 'prod'
  ? process.env.EXPENSES_TABLE
  : process.env.BETA_EXPENSES_TABLE;

export const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};
