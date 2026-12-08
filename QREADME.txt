npm run start:dev

npx tsx drizzle/run-migration.ts
npm run deploy:functions:dev    

npm run deploy:prod      

npm run dev    


npm run env:dev              # 1. Select env (.env.dev -> .env)
npm run db:harness:setup     # 2. Migrate + idempotent test seed (or db:harness:migrate + db:seed:test)
npm run dev                  # 3. Start API (:3000); optional: npm run dev --prefix frontend
# 4. Run Insomnia collection (docs/insomnia/) or curl /twhook & /api/internal/harness/tick