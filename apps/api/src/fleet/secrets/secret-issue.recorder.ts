import { Injectable } from '@nestjs/common';
import { PrismaSecretIssueRepository, type NewSecretIssue } from './secret-issue.repository';

/** The hand-out record, for the modules that give values to jobs: the repository itself is not exported. */
@Injectable()
export class SecretIssueRecorder {
  constructor(private readonly issues: PrismaSecretIssueRepository) {}

  /** Call inside the txManager.run that records the activity. True only for the first hand-out. */
  record(issue: NewSecretIssue): Promise<boolean> {
    return this.issues.recordIssue(issue);
  }
}
