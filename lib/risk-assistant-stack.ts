import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  StackProps,
  Tags,
} from 'aws-cdk-lib';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import {
  InstanceClass,
  InstanceSize,
  InstanceType,
  Peer,
  Port,
  SecurityGroup,
  SubnetType,
  Vpc,
} from 'aws-cdk-lib/aws-ec2';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import { FunctionUrlAuthType, Runtime } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import {
  Credentials,
  DatabaseInstance,
  DatabaseInstanceEngine,
  ParameterGroup,
  PostgresEngineVersion,
} from 'aws-cdk-lib/aws-rds';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { Queue } from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { join } from 'node:path';

const APP_ID = 'aa7db2fc-d07a-418a-b0e7-83965e46eac6';
const APP_ARI = `ari:cloud:ecosystem::app/${APP_ID}`;
const INSTALLATION_ID =
  'ari:cloud:ecosystem::installation/8f1516b9-b3d5-44db-a39b-b464a5fa4f84';
const BUG_ISSUE_TYPE_ID = '10005';
const DATABASE_NAME = 'risk_assistant';
const OPENAI_SECRET_NAME = 'risk-assistant/dev/openai';

export class RiskAssistantStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const vpc = new Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          name: 'public',
          subnetType: SubnetType.PUBLIC,
          cidrMask: 24,
        },
        {
          // Keep the legacy group name so the existing RDS instance is not replaced.
          name: 'private',
          subnetType: SubnetType.PUBLIC,
          cidrMask: 24,
        },
      ],
    });

    const databaseSecurityGroup = new SecurityGroup(
      this,
      'DatabaseSecurityGroup',
      {
        vpc,
        allowAllOutbound: false,
      },
    );
    databaseSecurityGroup.addIngressRule(
      Peer.anyIpv4(),
      Port.tcp(5432),
      'Public PostgreSQL access for the MVP',
    );

    const deadLetterQueue = new Queue(this, 'IndexingDeadLetterQueue', {
      retentionPeriod: Duration.days(14),
    });
    const indexingQueue = new Queue(this, 'IndexingQueue', {
      visibilityTimeout: Duration.seconds(720),
      deadLetterQueue: {
        queue: deadLetterQueue,
        maxReceiveCount: 5,
      },
    });

    const tokenTable = new Table(this, 'ForgeTokenTable', {
      partitionKey: {
        name: 'installationId',
        type: AttributeType.STRING,
      },
      billingMode: BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const databaseParameterGroup = new ParameterGroup(
      this,
      'DatabaseParameterGroup',
      {
        engine: DatabaseInstanceEngine.postgres({
          version: PostgresEngineVersion.VER_16_13,
        }),
        parameters: {
          'rds.force_ssl': '1',
        },
      },
    );

    const database = new DatabaseInstance(this, 'Database', {
      engine: DatabaseInstanceEngine.postgres({
        version: PostgresEngineVersion.VER_16_13,
      }),
      instanceType: InstanceType.of(InstanceClass.T4G, InstanceSize.MICRO),
      credentials: Credentials.fromGeneratedSecret('risk_assistant'),
      databaseName: DATABASE_NAME,
      allocatedStorage: 20,
      maxAllocatedStorage: 50,
      storageEncrypted: true,
      multiAz: false,
      publiclyAccessible: true,
      backupRetention: Duration.days(1),
      deletionProtection: false,
      removalPolicy: RemovalPolicy.SNAPSHOT,
      parameterGroup: databaseParameterGroup,
      securityGroups: [databaseSecurityGroup],
      vpc,
      vpcSubnets: { subnetGroupName: 'private' },
    });

    if (!database.secret) {
      throw new Error('RDS secret was not created');
    }
    const databaseSecret = database.secret;
    const openAiSecret = Secret.fromSecretNameV2(
      this,
      'OpenAiSecret',
      OPENAI_SECRET_NAME,
    );

    const forgeReceiver = new NodejsFunction(this, 'ForgeReceiver', {
      entry: join(__dirname, '../src/forge-receiver.ts'),
      handler: 'handler',
      runtime: Runtime.NODEJS_22_X,
      timeout: Duration.seconds(10),
      memorySize: 256,
      description: 'Validated Forge Remote ingress for Risk Assistant',
      environment: {
        APP_ID,
        APP_ARI,
        EXPECTED_INSTALLATION_ID: INSTALLATION_ID,
        INDEXING_QUEUE_URL: indexingQueue.queueUrl,
        TOKEN_TABLE_NAME: tokenTable.tableName,
      },
    });
    indexingQueue.grantSendMessages(forgeReceiver);
    tokenTable.grantWriteData(forgeReceiver);

    const indexingWorker = new NodejsFunction(this, 'IndexingWorker', {
      entry: join(__dirname, '../src/indexing-worker.ts'),
      handler: 'handler',
      runtime: Runtime.NODEJS_22_X,
      timeout: Duration.seconds(120),
      memorySize: 512,
      description: 'Fetches Jira Bugs and builds the pgvector index',
      environment: {
        DATABASE_NAME,
        DATABASE_SECRET_ARN: databaseSecret.secretArn,
        JIRA_BUG_ISSUE_TYPE_ID: BUG_ISSUE_TYPE_ID,
        OPENAI_SECRET_ARN: openAiSecret.secretArn,
        TOKEN_TABLE_NAME: tokenTable.tableName,
        NODE_EXTRA_CA_CERTS: '/var/runtime/ca-cert.pem',
      },
    });
    indexingWorker.addEventSource(
      new SqsEventSource(indexingQueue, {
        batchSize: 1,
        enabled: true,
        maxConcurrency: 5,
        reportBatchItemFailures: true,
      }),
    );
    databaseSecret.grantRead(indexingWorker);
    openAiSecret.grantRead(indexingWorker);
    tokenTable.grantReadData(indexingWorker);

    const migrationFunction = new NodejsFunction(this, 'DatabaseMigration', {
      entry: join(__dirname, '../src/database-migration.ts'),
      handler: 'handler',
      runtime: Runtime.NODEJS_22_X,
      timeout: Duration.seconds(120),
      memorySize: 256,
      description: 'IAM-invoked PostgreSQL schema migration',
      environment: {
        DATABASE_NAME,
        DATABASE_SECRET_ARN: databaseSecret.secretArn,
        NODE_EXTRA_CA_CERTS: '/var/runtime/ca-cert.pem',
      },
    });
    databaseSecret.grantRead(migrationFunction);

    const riskAssessmentFunction = new NodejsFunction(
      this,
      'RiskAssessmentFunction',
      {
        entry: join(__dirname, '../src/risk-assessment.ts'),
        handler: 'handler',
        runtime: Runtime.NODEJS_22_X,
        timeout: Duration.seconds(23),
        memorySize: 512,
        description: 'Evaluates Jira issue risks using indexed historical bugs',
        environment: {
          APP_ID,
          APP_ARI,
          EXPECTED_INSTALLATION_ID: INSTALLATION_ID,
          DATABASE_NAME,
          DATABASE_SECRET_ARN: databaseSecret.secretArn,
          OPENAI_SECRET_ARN: openAiSecret.secretArn,
          RISK_ANALYSIS_MODEL: 'gpt-5-mini',
          RISK_CANDIDATE_LIMIT: '20',
          // Story 3: chosen on test/fixtures/search-relevance.json with `npm run eval:search`.
          RISK_ANALYSIS_LIMIT: '15',
          RISK_MIN_SIMILARITY: '0.525',
          RISK_QUERY_TEXT: 'summary-description',
          NODE_EXTRA_CA_CERTS: '/var/runtime/ca-cert.pem',
        },
      },
    );
    databaseSecret.grantRead(riskAssessmentFunction);
    openAiSecret.grantRead(riskAssessmentFunction);

    // Dev-only search evaluation for story 3, invoked through IAM by `npm run eval:search`.
    const searchEvaluationFunction = new NodejsFunction(
      this,
      'SearchEvaluationFunction',
      {
        entry: join(__dirname, '../src/search-evaluation.ts'),
        handler: 'handler',
        functionName: 'risk-assistant-dev-search-evaluation',
        runtime: Runtime.NODEJS_22_X,
        timeout: Duration.seconds(300),
        memorySize: 256,
        description: 'IAM-invoked search relevance evaluation without LLM',
        environment: {
          DATABASE_NAME,
          DATABASE_SECRET_ARN: databaseSecret.secretArn,
          OPENAI_SECRET_ARN: openAiSecret.secretArn,
          NODE_EXTRA_CA_CERTS: '/var/runtime/ca-cert.pem',
        },
      },
    );
    databaseSecret.grantRead(searchEvaluationFunction);
    openAiSecret.grantRead(searchEvaluationFunction);

    const riskAssessmentUrl = riskAssessmentFunction.addFunctionUrl({
      authType: FunctionUrlAuthType.NONE,
    });

    const functionUrl = forgeReceiver.addFunctionUrl({
      authType: FunctionUrlAuthType.NONE,
    });

    Tags.of(this).add('Project', 'risk-assistant');
    Tags.of(this).add('Environment', 'development');

    new CfnOutput(this, 'BackendUrl', {
      value: functionUrl.url,
      description: 'Forge Remote base URL',
    });
    new CfnOutput(this, 'RiskAssessmentUrl', {
      value: riskAssessmentUrl.url,
      description: 'Forge Remote base URL for synchronous risk assessment',
    });
    new CfnOutput(this, 'DatabaseMigrationFunctionName', {
      value: migrationFunction.functionName,
    });
    new CfnOutput(this, 'SearchEvaluationFunctionName', {
      value: searchEvaluationFunction.functionName,
    });
    new CfnOutput(this, 'IndexingQueueUrl', {
      value: indexingQueue.queueUrl,
    });
    new CfnOutput(this, 'TokenTableName', {
      value: tokenTable.tableName,
    });
  }
}
