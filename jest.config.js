/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/tests'],
  globalSetup: '<rootDir>/tests/jest.pg.globalSetup.cjs',
  globalTeardown: '<rootDir>/tests/jest.pg.globalTeardown.cjs',
  setupFilesAfterEnv: ['<rootDir>/tests/jest.setup.env.ts'],
  testTimeout: 30000,
  collectCoverageFrom: [
    'src/routes/**/*.ts',
    'src/services/**/*.ts',
    'src/middleware/**/*.ts',
    'src/lib/fifoStock.ts',
    '!src/**/*.d.ts',
  ],
  moduleFileExtensions: ['ts', 'js', 'json'],
  testMatch: ['<rootDir>/tests/**/*.test.ts'],
  testPathIgnorePatterns: ['/node_modules/', 'integrationEnv\\.ts', '<rootDir>/tests/manual/', '<rootDir>/tests/scripts/'],
  moduleNameMapper: {
    '^uuid$': '<rootDir>/tests/jest.uuid.mock.js',
  },
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: '<rootDir>/tests/tsconfig.json' }],
  },
};
